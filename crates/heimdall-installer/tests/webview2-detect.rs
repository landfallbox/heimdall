#[cfg(all(windows, feature = "webview2"))]
#[test]
fn webview2_runtime_is_detected_on_this_machine() {
    // The machine running this suite has WebView2 installed (HKLM WOW6432Node
    // EdgeUpdate Clients pv). If detection regresses, this fails loudly.
    assert!(
        heimdall_installer::ui::host::webview2_available(),
        "WebView2 runtime not detected"
    );
}
