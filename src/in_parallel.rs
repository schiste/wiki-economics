use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Runs `work` on every item with up to `workers` threads and returns the
/// results in the order of the items.
///
/// Meant for work that mostly waits, such as reading many small files over
/// the network. Every item is processed, even when an earlier one fails.
pub(crate) fn map_in_order<T: Sync, R: Send>(
    items: &[T],
    workers: usize,
    work: impl Fn(&T) -> R + Sync,
) -> Vec<R> {
    let next = AtomicUsize::new(0);
    let results = Mutex::new(Vec::with_capacity(items.len()));
    std::thread::scope(|scope| {
        for _ in 0..workers.clamp(1, items.len().max(1)) {
            scope.spawn(|| {
                loop {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    let Some(item) = items.get(index) else { break };
                    let result = work(item);
                    let mut finished = results.lock().expect("result list mutex poisoned");
                    finished.push((index, result));
                }
            });
        }
    });
    let mut results = results.into_inner().expect("result list mutex poisoned");
    results.sort_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, result)| result).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    #[test]
    fn results_keep_the_order_of_the_items() {
        let items = (0..100).collect::<Vec<_>>();
        assert_eq!(
            map_in_order(&items, 8, |item| item * 2),
            (0..200).step_by(2).collect::<Vec<_>>()
        );
        assert!(map_in_order(&[] as &[i32], 8, |item| *item).is_empty());
    }

    #[test]
    fn items_are_processed_at_the_same_time() {
        // Neither call returns before the other one has started.
        let both = Barrier::new(2);
        assert_eq!(map_in_order(&[1, 2], 2, |_| both.wait()).len(), 2);
    }
}
