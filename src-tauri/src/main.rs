// Windows 下始终隐藏控制台窗口（debug 构建也不弹 cmd 黑框）
#![windows_subsystem = "windows"]

/// 只转发 xcap 的日志（诊断截屏后端问题，如边框、回退到 GDI 等）。
struct XcapLogger;

impl log::Log for XcapLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.target().starts_with("xcap")
    }
    fn log(&self, record: &log::Record) {
        if self.enabled(record.metadata()) {
            eprintln!("[xcap:{}] {}", record.level(), record.args());
        }
    }
    fn flush(&self) {}
}

fn main() {
    static LOGGER: XcapLogger = XcapLogger;
    let _ = log::set_logger(&LOGGER);
    log::set_max_level(log::LevelFilter::Debug);
    esearch_tauri_lib::run()
}
