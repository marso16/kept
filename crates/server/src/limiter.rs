use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Sliding-window counters kept in memory, keyed by strings like "login:alice".
/// Limits reset when the server restarts, which is fine for abuse protection.
#[derive(Default)]
pub struct RateLimiter {
    hits: Mutex<HashMap<String, VecDeque<Instant>>>,
}

impl RateLimiter {
    /// Whether `key` already reached `max` hits within `window`.
    pub fn is_limited(&self, key: &str, max: usize, window: Duration) -> bool {
        let mut hits = self.hits.lock().unwrap();
        let Some(times) = hits.get_mut(key) else {
            return false;
        };
        let now = Instant::now();
        while times
            .front()
            .is_some_and(|t| now.duration_since(*t) >= window)
        {
            times.pop_front();
        }
        times.len() >= max
    }

    pub fn record(&self, key: &str) {
        let mut hits = self.hits.lock().unwrap();
        if hits.len() > 10_000 {
            // Drop counters that have gone quiet so the map cannot grow forever.
            let hour = Duration::from_secs(3600);
            hits.retain(|_, times| times.back().is_some_and(|t| t.elapsed() < hour));
        }
        hits.entry(key.to_owned())
            .or_default()
            .push_back(Instant::now());
    }

    /// Records a hit unless the limit is already reached. Returns whether it was allowed.
    pub fn hit(&self, key: &str, max: usize, window: Duration) -> bool {
        if self.is_limited(key, max, window) {
            return false;
        }
        self.record(key);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_up_to_max_within_the_window() {
        let limiter = RateLimiter::default();
        let window = Duration::from_secs(60);
        assert!(limiter.hit("k", 2, window));
        assert!(limiter.hit("k", 2, window));
        assert!(!limiter.hit("k", 2, window));
        assert!(limiter.hit("other", 2, window));
    }

    #[test]
    fn old_hits_expire() {
        let limiter = RateLimiter::default();
        assert!(limiter.hit("k", 1, Duration::from_millis(20)));
        std::thread::sleep(Duration::from_millis(30));
        assert!(limiter.hit("k", 1, Duration::from_millis(20)));
    }
}
