/// Keeps usable window dimensions in logical pixels, independently of monitor DPI.
pub struct WindowGeometry {
    minimum: (f64, f64),
    last_size: (f64, f64),
}

impl WindowGeometry {
    pub fn new(default: (f64, f64), minimum: (f64, f64)) -> Self {
        Self {
            minimum,
            last_size: (default.0.max(minimum.0), default.1.max(minimum.1)),
        }
    }

    /// Returns a recovery size only for a damaged, restored window. Minimized
    /// and maximized dimensions must never replace the normal restore size.
    pub fn observe(
        &mut self,
        width: u32,
        height: u32,
        scale: f64,
        minimized: bool,
        maximized: bool,
    ) -> Option<(f64, f64)> {
        if minimized || maximized || !scale.is_finite() || scale <= 0.0 {
            return None;
        }
        if (width as f64) < (self.minimum.0 * scale).round()
            || (height as f64) < (self.minimum.1 * scale).round()
        {
            return Some(self.last_size);
        }
        self.last_size = (
            (width as f64 / scale).max(self.minimum.0),
            (height as f64 / scale).max(self.minimum.1),
        );
        None
    }
}

pub fn should_hide_on_tray_click(
    visible: bool,
    minimized: bool,
    usable_size: bool,
    focused: bool,
) -> bool {
    visible && !minimized && usable_size && focused
}

#[cfg(test)]
mod tests {
    use super::*;

    fn geometry() -> WindowGeometry {
        WindowGeometry::new((820.0, 620.0), (520.0, 500.0))
    }

    #[test]
    fn collapsed_window_recovers_without_restarting() {
        let mut geometry = geometry();
        for (width, height) in [(210, 30), (820, 30), (0, 0)] {
            assert_eq!(
                geometry.observe(width, height, 1.0, false, false),
                Some((820.0, 620.0)),
            );
        }
    }

    #[test]
    fn remembers_user_size_but_not_minimized_or_maximized_dimensions() {
        let mut geometry = geometry();
        assert_eq!(geometry.observe(1000, 700, 1.0, false, false), None);
        assert_eq!(geometry.observe(0, 0, 1.0, true, false), None);
        assert_eq!(geometry.observe(1920, 1080, 1.0, false, true), None);
        assert_eq!(
            geometry.observe(210, 30, 1.0, false, false),
            Some((1000.0, 700.0)),
        );
    }

    #[test]
    fn keeps_logical_size_when_monitor_scale_changes() {
        let mut geometry = geometry();
        assert_eq!(geometry.observe(1500, 1050, 1.5, false, false), None);
        assert_eq!(
            geometry.observe(210, 30, 2.0, false, false),
            Some((1000.0, 700.0)),
        );
        assert_eq!(geometry.observe(2000, 1400, 2.0, false, false), None);
    }

    #[test]
    fn minimum_dimensions_allow_physical_pixel_rounding() {
        let mut geometry = geometry();
        assert_eq!(geometry.observe(858, 825, 1.65, false, false), None);
        assert_eq!(geometry.observe(650, 625, 1.25, false, false), None);
        assert_eq!(geometry.observe(693, 667, 1.333, false, false), None);
        assert_eq!(
            geometry.observe(210, 30, 1.0, false, false).unwrap().0,
            520.0,
        );
    }

    #[test]
    fn invalid_scale_does_not_poison_recovery_size() {
        let mut geometry = geometry();
        for scale in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(geometry.observe(820, 620, scale, false, false), None);
        }
        assert_eq!(
            geometry.observe(210, 30, 1.0, false, false),
            Some((820.0, 620.0)),
        );
    }

    #[test]
    fn tray_restores_hidden_minimized_and_collapsed_windows() {
        assert!(!should_hide_on_tray_click(false, false, true, true));
        assert!(!should_hide_on_tray_click(true, true, false, true));
        assert!(!should_hide_on_tray_click(true, true, true, true));
        assert!(!should_hide_on_tray_click(true, false, false, true));
        assert!(!should_hide_on_tray_click(true, false, true, false));
        assert!(should_hide_on_tray_click(true, false, true, true));
    }
}
