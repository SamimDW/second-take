//! Single-channel waveform reduction and streaming PCM16 WAV encoding.
//! The host supplies at most BLOCK samples per call. Memory use stays constant
//! even for longer takes. No allocator or external dependencies.
const BLOCK: usize = 65536;

fn header(rate: u32, samples: u32) -> [u8; 44] {
    let mut h = [0; 44];
    h[..4].copy_from_slice(b"RIFF");
    h[4..8].copy_from_slice(&(36 + samples * 2).to_le_bytes());
    h[8..16].copy_from_slice(b"WAVEfmt ");
    h[16..20].copy_from_slice(&16u32.to_le_bytes());
    h[20..24].copy_from_slice(&[1, 0, 1, 0]);
    h[24..28].copy_from_slice(&rate.to_le_bytes());
    h[28..32].copy_from_slice(&(rate * 2).to_le_bytes());
    h[32..36].copy_from_slice(&[2, 0, 16, 0]);
    h[36..40].copy_from_slice(b"data");
    h[40..].copy_from_slice(&(samples * 2).to_le_bytes());
    h
}

fn encode(src: &[f32], dest: &mut [u8]) {
    for (&v, bytes) in src.iter().zip(dest.chunks_exact_mut(2)) {
        // Float-to-integer conversions saturate. Preserve every PCM16 level
        // on a lossless read/write, including the asymmetric negative endpoint.
        bytes.copy_from_slice(&((v * 32768.).round() as i16).to_le_bytes());
    }
}

fn envelope(src: &[f32], size: usize, dest: &mut [f32]) {
    for (samples, out) in src.chunks(size).zip(dest.chunks_exact_mut(2)) {
        let (mut low, mut high) = (0f32, 0f32);
        for &s in samples {
            low = low.min(s);
            high = high.max(s);
        }
        out[0] = low;
        out[1] = high;
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    use std::ptr::addr_of_mut;
    static mut INPUT: [f32; BLOCK] = [0.; BLOCK];
    static mut OUTPUT: [f32; BLOCK] = [0.; BLOCK];

    #[no_mangle]
    pub extern "C" fn input() -> *mut f32 {
        addr_of_mut!(INPUT).cast()
    }
    #[no_mangle]
    pub extern "C" fn output() -> *mut f32 {
        addr_of_mut!(OUTPUT).cast()
    }
    #[no_mangle]
    pub extern "C" fn capacity() -> usize {
        BLOCK
    }

    // SAFETY for the three exports below: the module runs on one thread
    // with no reentrant imports. Buffers are disjoint and each length is
    // checked against the array allocation before creating a slice.
    #[no_mangle]
    pub extern "C" fn peaks(len: usize, size: usize) -> usize {
        if len > BLOCK || size < 2 {
            return 0;
        }
        let n = 2 * len.div_ceil(size);
        unsafe {
            envelope(
                std::slice::from_raw_parts(input(), len),
                size,
                std::slice::from_raw_parts_mut(output(), n),
            );
        }
        n
    }

    #[no_mangle]
    pub extern "C" fn pcm(len: usize) -> usize {
        if len > BLOCK {
            return 0;
        }
        unsafe {
            encode(
                std::slice::from_raw_parts(input(), len),
                std::slice::from_raw_parts_mut(output().cast(), len * 2),
            );
        }
        len * 2
    }

    #[no_mangle]
    pub extern "C" fn wav(rate: u32, len: u32) -> usize {
        if rate > 192000 || len > 1_000_000_000 {
            return 0;
        }
        unsafe {
            output().cast::<[u8; 44]>().write(header(rate, len));
        }
        44
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trip_all_pcm_values() {
        let data: Vec<f32> = (i16::MIN..=i16::MAX).map(|i| i as f32 / 32768.).collect();
        let mut out = vec![0; BLOCK * 2];
        encode(&data, &mut out);
        for (i, pair) in (i16::MIN..=i16::MAX).zip(out.chunks_exact(2)) {
            assert_eq!(pair, i.to_le_bytes());
        }
    }
    #[test]
    fn header_sizes_and_rate() {
        let h = header(24000, 123456);
        for (i, value) in [(4, 246948u32), (24, 24000), (28, 48000), (40, 246912)] {
            assert_eq!(h[i..i + 4], value.to_le_bytes());
        }
    }
    #[test]
    fn includes_partial_last_bin() {
        let mut out = [0.; 4];
        envelope(&[-0.8, 0.6, 0.3], 2, &mut out);
        assert_eq!(out, [-0.8, 0.6, 0., 0.3]);
    }
}
