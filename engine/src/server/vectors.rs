//! Vectors, and a fast first pass over many of them.
//!
//! A full vector has one signed byte per number and stays on disk. Its signature
//! has one bit per number and stays in memory: 128 bytes for 1,024 numbers.
use anyhow::{Result, bail};

#[derive(Clone, Debug, PartialEq)]
pub struct Vector(Vec<i8>);

impl Vector {
    /// The scale differs per vector, which the cosine does not notice.
    pub fn from_floats(numbers: &[f32]) -> Result<Vector> {
        let top = numbers.iter().fold(0f32, |m, n| m.max(n.abs()));
        let usable = numbers.iter().all(|n| n.is_finite()) && top > 0.0;
        if !usable || !numbers.len().is_multiple_of(64) {
            bail!("the embedder returned an unusable vector");
        }
        Ok(Vector(
            numbers
                .iter()
                .map(|n| (n / top * 127.0).round() as i8)
                .collect(),
        ))
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn bytes(&self) -> Vec<u8> {
        self.0.iter().map(|n| *n as u8).collect()
    }

    pub fn signature(&self) -> Vec<u8> {
        self.0
            .chunks(8)
            .map(|c| c.iter().fold(0, |byte, n| byte << 1 | u8::from(*n > 0)))
            .collect()
    }

    /// Against the bytes of another vector. Zero when the lengths differ.
    pub fn cosine(&self, other: &[u8]) -> f32 {
        if other.len() != self.0.len() {
            return 0.0;
        }
        let (mut dot, mut a2, mut b2) = (0i32, 0i32, 0i32);
        for (a, b) in self.0.iter().zip(other) {
            let (a, b) = (i32::from(*a), i32::from(*b as i8));
            dot += a * b;
            a2 += a * a;
            b2 += b * b;
        }
        if a2 == 0 || b2 == 0 {
            return 0.0;
        }
        (f64::from(dot) / (f64::from(a2) * f64::from(b2)).sqrt()) as f32
    }
}

/// All signatures of one store, in flat lists that a scan can run through.
#[derive(Default)]
pub struct Signatures {
    passages: Vec<i64>,
    sessions: Vec<i64>,
    bits: Vec<u64>,
    words: usize,
}

impl Signatures {
    pub fn add(&mut self, passage: i64, session: i64, bits: &[u8]) {
        if self.words == 0 {
            self.words = bits.len() / 8;
        }
        // One model gives one length. Anything else cannot be compared.
        if bits.is_empty() || bits.len() != self.words * 8 {
            return;
        }
        self.passages.push(passage);
        self.sessions.push(session);
        self.bits.extend(words(bits));
    }

    /// The passages of these sessions whose signatures differ the least.
    pub fn nearest(&self, bits: &[u8], sessions: &[i64], count: usize) -> Vec<i64> {
        if self.words == 0 || bits.len() != self.words * 8 || count == 0 {
            return Vec::new();
        }
        let query: Vec<u64> = words(bits).collect();
        // Session numbers are small and dense, so a list beats a hash set here.
        let mut wanted = vec![false; sessions.iter().max().map_or(0, |m| *m as usize + 1)];
        for session in sessions {
            wanted[*session as usize] = true;
        }
        let mut found: Vec<(u32, usize)> = self
            .bits
            .chunks_exact(self.words)
            .enumerate()
            .filter(|(i, _)| wanted.get(self.sessions[*i] as usize) == Some(&true))
            .map(|(i, own)| {
                let differ = own.iter().zip(&query).map(|(a, b)| (a ^ b).count_ones());
                (differ.sum(), i)
            })
            .collect();
        if found.len() > count {
            found.select_nth_unstable(count);
            found.truncate(count);
        }
        found.into_iter().map(|(_, i)| self.passages[i]).collect()
    }
}

fn words(bits: &[u8]) -> impl Iterator<Item = u64> + '_ {
    bits.as_chunks::<8>()
        .0
        .iter()
        .map(|c| u64::from_be_bytes(*c))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A repeatable stand-in for random numbers around zero.
    fn noise(seed: u64) -> impl Iterator<Item = f32> {
        let mut x = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
        std::iter::repeat_with(move || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x % 2001) as f32 / 1000.0 - 1.0
        })
    }

    #[test]
    fn bytes_keep_the_cosine() {
        let a: Vec<f32> = noise(1).take(1024).collect();
        let b: Vec<f32> = a.iter().zip(noise(2)).map(|(a, n)| a + n * 0.5).collect();
        let dot = |x: &[f32], y: &[f32]| x.iter().zip(y).map(|(a, b)| a * b).sum::<f32>();
        let exact = dot(&a, &b) / (dot(&a, &a) * dot(&b, &b)).sqrt();
        let (a, b) = (
            Vector::from_floats(&a).unwrap(),
            Vector::from_floats(&b).unwrap(),
        );
        assert!((a.cosine(&b.bytes()) - exact).abs() < 0.005);
        assert!((a.cosine(&a.bytes()) - 1.0).abs() < 1e-6);
        assert_eq!(a.cosine(&[1, 2, 3]), 0.0);
        let mut nan = [1.0; 64];
        nan[3] = f32::NAN;
        for bad in [&[][..], &[0.0; 64], &nan, &[f32::INFINITY; 64], &[1.0; 65]] {
            assert!(Vector::from_floats(bad).is_err());
        }
    }

    #[test]
    fn signatures_find_the_close_ones_in_the_sessions_asked_for() {
        let base: Vec<f32> = noise(7).take(1024).collect();
        let near = |seed| -> Vector {
            let mixed: Vec<f32> = base
                .iter()
                .zip(noise(seed))
                .map(|(a, n)| a + n * 0.6)
                .collect();
            Vector::from_floats(&mixed).unwrap()
        };
        let mut index = Signatures::default();
        for i in 0..2000 {
            let far: Vec<f32> = noise(100 + i).take(1024).collect();
            let far = Vector::from_floats(&far).unwrap();
            index.add(i as i64, (i % 4) as i64, &far.signature());
        }
        for i in 0..8 {
            index.add(5000 + i, i % 2, &near(50 + i as u64).signature());
        }
        let query = Vector::from_floats(&base).unwrap().signature();
        let mut got = index.nearest(&query, &[0, 1, 2, 3], 8);
        got.sort_unstable();
        assert_eq!(got, (5000..5008).collect::<Vec<i64>>());
        let mut got = index.nearest(&query, &[1], 4);
        got.sort_unstable();
        assert_eq!(got, [5001, 5003, 5005, 5007]);
        assert!(index.nearest(&query, &[], 4).is_empty());
        assert!(index.nearest(&query[..8], &[1], 4).is_empty());
    }
}
