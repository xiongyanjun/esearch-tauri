//! Mutex 中毒后的统一兜底：某次操作里一次意外 panic 会让对应 `Mutex` 中毒，
//! 默认的 `.lock().unwrap()` 会让后续所有访问跟着连环 panic，整个窗口/功能
//! 彻底不可恢复，只能重启应用。这里统一"中毒也能拿到锁"（代价至多是拿到对方
//! panic 那一刻的半完成数据，远好于直接崩溃）。
use std::sync::{Mutex, MutexGuard};

/// 给 `Mutex<T>` 加一个不会因中毒而 panic 的取锁方法。
pub trait LockExt<T> {
    /// 等价于 `.lock().unwrap()`，但锁中毒时取出中毒前的内部数据而不是 panic。
    fn lock_recover(&self) -> MutexGuard<'_, T>;
}

impl<T> LockExt<T> for Mutex<T> {
    fn lock_recover(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
