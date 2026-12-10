use num_complex::Complex;
use realfft::{RealFftPlanner, RealToComplex};
use std::f32::consts::PI;
use std::sync::Arc;
use wasm_bindgen::prelude::*;

struct SparseBin {
    indices: Vec<usize>,
    weights: Vec<Complex<f32>>,
}

// Semitone offsets of harmonics 1..=10 relative to the fundamental.
const HARMONIC_OFFSETS: [usize; 10] = [0, 12, 19, 24, 28, 31, 34, 36, 38, 40];
// How much of a detected fundamental to remove from each harmonic note.
const HARMONIC_COEFFS: [f32; 9] = [0.80, 0.45, 0.25, 0.18, 0.14, 0.11, 0.09, 0.08, 0.07];

#[wasm_bindgen]
pub struct CqtEngine {
    fft_size: usize,
    hop_size: usize,
    bins_per_octave: usize,
    fft: Arc<dyn RealToComplex<f32>>,
    sparse_bins: Vec<SparseBin>,
    ring_buffer: Vec<f32>,
    write_pos: usize,
    samples_since_hop: usize,
    time_scratch: Vec<f32>,
    freq_scratch: Vec<Complex<f32>>,
    fft_scratch: Vec<Complex<f32>>,
    magnitudes: Vec<f32>,
    note_energies: Vec<f32>,
    raw_note_energies: Vec<f32>,
}

#[wasm_bindgen]
impl CqtEngine {
    #[wasm_bindgen(constructor)]
    pub fn new(
        sample_rate: f32,
        f_min: f32,
        num_notes: usize,
        bins_per_octave: usize,
        hop_size: usize,
    ) -> Self {
        assert!(sample_rate > 0.0, "sample_rate must be positive");
        assert!(f_min > 0.0, "f_min must be positive");
        assert!(num_notes > 0, "num_notes must be positive");
        assert!(bins_per_octave > 0, "bins_per_octave must be positive");
        assert!(
            bins_per_octave % 12 == 0,
            "bins_per_octave must be a multiple of 12"
        );
        assert!(hop_size > 0, "hop_size must be positive");

        let bins_per_semi = bins_per_octave / 12;
        let num_bins = num_notes * bins_per_semi;
        let q = 1.0 / (2.0_f32.powf(1.0 / bins_per_octave as f32) - 1.0);
        let max_len = (q * sample_rate / f_min).ceil() as usize;
        let fft_size = max_len.next_power_of_two().max(2);

        let mut planner = RealFftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(fft_size);
        let fft_scratch = fft.make_scratch_vec();

        let mut sparse_bins = Vec::with_capacity(num_bins);

        for k in 0..num_bins {
            let freq = f_min * 2.0_f32.powf(k as f32 / bins_per_octave as f32);
            let n_k = ((q * sample_rate / freq).ceil() as usize).min(fft_size);

            let mut re_time = vec![0.0_f32; fft_size];
            let mut im_time = vec![0.0_f32; fft_size];
            // The ring buffer is copied oldest-first into `time_scratch`, so
            // place the kernel at the end of the FFT window to analyse the most
            // recent `n_k` samples instead of stale audio from the start of
            // the ring buffer.
            let offset = fft_size - n_k;
            for n in 0..n_k {
                let win = 0.5 * (1.0 - (2.0 * PI * n as f32 / n_k as f32).cos());
                // Positive-frequency complex exponential: after the forward
                // FFT its energy lands in the positive (reported) half of the
                // spectrum, which is the only half we evaluate.
                let phase = 2.0 * PI * freq * (n as f32) / sample_rate;
                re_time[offset + n] = (win / n_k as f32) * phase.cos();
                im_time[offset + n] = (win / n_k as f32) * phase.sin();
            }

            let mut re_spec = fft.make_output_vec();
            let mut im_spec = fft.make_output_vec();
            fft.process(&mut re_time, &mut re_spec).unwrap();
            fft.process(&mut im_time, &mut im_spec).unwrap();

            // Leverage Hermitian symmetry for real input signals. The
            // 1/fft_size normalisation is applied after the sparse dot product
            // so the weights stay O(1) and the cutoff remains above FFT noise.
            let mut indices = Vec::new();
            let mut weights = Vec::new();

            for i in 0..re_spec.len() {
                let sym = if i == 0 || i == fft_size / 2 {
                    1.0
                } else {
                    2.0
                };
                let k_val = re_spec[i] + Complex::new(0.0, 1.0) * im_spec[i];
                let weight = k_val.conj() * sym;

                if weight.norm() > 1e-4 {
                    indices.push(i);
                    weights.push(weight);
                }
            }
            sparse_bins.push(SparseBin { indices, weights });
        }

        let freq_len = fft.make_output_vec().len();

        Self {
            fft_size,
            hop_size,
            bins_per_octave,
            fft,
            sparse_bins,
            ring_buffer: vec![0.0; fft_size],
            write_pos: 0,
            samples_since_hop: 0,
            time_scratch: vec![0.0; fft_size],
            freq_scratch: vec![Complex::new(0.0, 0.0); freq_len],
            fft_scratch,
            magnitudes: vec![0.0; num_bins],
            note_energies: vec![0.0; num_notes],
            raw_note_energies: vec![0.0; num_notes],
        }
    }

    /// Push an AudioWorklet block. Returns true when a new CQT frame is ready.
    pub fn push_samples(&mut self, chunk: &[f32]) -> bool {
        for &sample in chunk {
            self.ring_buffer[self.write_pos] = sample;
            self.write_pos = (self.write_pos + 1) % self.fft_size;
            self.samples_since_hop += 1;
        }

        if self.samples_since_hop >= self.hop_size {
            self.samples_since_hop %= self.hop_size;
            self.compute_cqt();
            true
        } else {
            false
        }
    }

    fn compute_cqt(&mut self) {
        let first_part = self.fft_size - self.write_pos;
        self.time_scratch[..first_part].copy_from_slice(&self.ring_buffer[self.write_pos..]);
        self.time_scratch[first_part..].copy_from_slice(&self.ring_buffer[..self.write_pos]);

        self.fft
            .process_with_scratch(
                &mut self.time_scratch,
                &mut self.freq_scratch,
                &mut self.fft_scratch,
            )
            .unwrap();

        let inv_fft_size = 1.0 / self.fft_size as f32;
        for (k, bin) in self.sparse_bins.iter().enumerate() {
            let mut sum = Complex::new(0.0, 0.0);
            for (&idx, &w) in bin.indices.iter().zip(bin.weights.iter()) {
                sum += self.freq_scratch[idx] * w;
            }
            self.magnitudes[k] = sum.norm() * inv_fft_size;
        }

        // Collapse the fine CQT spectrum into exactly one energy per note.
        // Instead of sampling only the exact note bin (which misses detuned
        // guitar strings), find local spectral peaks and assign each peak to
        // its nearest semitone. Shoulders and sidelobes are not local maxima,
        // so they do not light up neighbouring notes.
        let bins_per_semi = self.bins_per_octave / 12;
        let num_notes = self.note_energies.len();
        let num_bins = self.magnitudes.len();
        self.note_energies.fill(0.0);

        let max_magnitude = self.magnitudes.iter().copied().fold(0.0_f32, f32::max);
        let threshold = (max_magnitude * 1e-4).max(1e-6);

        for k in 0..num_bins {
            let magnitude = self.magnitudes[k];
            if magnitude < threshold {
                continue;
            }

            let is_left_peak = k == 0 || magnitude > self.magnitudes[k - 1];
            let is_right_peak = k + 1 == num_bins || magnitude >= self.magnitudes[k + 1];
            if !is_left_peak || !is_right_peak {
                continue;
            }

            let note = ((k as f32 / bins_per_semi as f32).round() as usize).min(num_notes - 1);
            if magnitude > self.note_energies[note] {
                self.note_energies[note] = magnitude;
            }
        }

        // Keep the raw peak energies, then compute a harmonic-salience score
        // for every candidate fundamental. Guitar fundamentals are often much
        // weaker than their overtones; summing the harmonic series (with a
        // square-root compression) recovers the fundamental instead of simply
        // reporting the strongest overtone.
        self.raw_note_energies
            .copy_from_slice(&self.note_energies);

        let max_raw = self
            .raw_note_energies
            .iter()
            .copied()
            .fold(0.0_f32, f32::max);
        // Keep sub-harmonic artefacts (which only have a tiny/no raw peak)
        // from suppressing real notes.
        let gate = (max_raw * 0.01).max(1e-4);

        for n in 0..num_notes {
            let mut salience = 0.0_f32;
            for (index, &offset) in HARMONIC_OFFSETS.iter().enumerate() {
                let harmonic = n + offset;
                if harmonic >= num_notes {
                    break;
                }
                let energy = self.raw_note_energies[harmonic].max(0.0);
                salience += energy.sqrt() / (index as f32 + 1.0);
            }
            self.note_energies[n] = salience;
        }

        // Notes with no fundamental peak (sub-harmonic artefacts of the
        // harmonic summation) must not suppress real notes above them.
        for n in 0..num_notes {
            if self.raw_note_energies[n] < gate {
                self.note_energies[n] = 0.0;
            }
        }

        // Remove the expected overtone series from higher notes, low to high,
        // so a fundamental wins over its own harmonics.
        for n in 0..num_notes {
            let fundamental = self.note_energies[n];
            if fundamental <= 0.005 {
                continue;
            }
            for (index, &offset) in HARMONIC_OFFSETS.iter().enumerate().skip(1) {
                let harmonic = n + offset;
                if harmonic >= num_notes {
                    break;
                }
                let coefficient = HARMONIC_COEFFS
                    .get(index - 1)
                    .copied()
                    .unwrap_or(0.0);
                self.note_energies[harmonic] =
                    (self.note_energies[harmonic] - coefficient * fundamental).max(0.0);
            }
        }
    }

    pub fn notes_ptr(&self) -> *const f32 {
        self.note_energies.as_ptr()
    }

    pub fn notes_len(&self) -> usize {
        self.note_energies.len()
    }
}
