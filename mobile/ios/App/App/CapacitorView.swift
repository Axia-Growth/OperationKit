import SwiftUI
import Capacitor
import WebKit

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        OperationKitBridgeViewController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}

/// The Operation Kit shell around the live web app (obj 902334).
///
/// The web app already lays itself out for a phone, a foldable's outer screen and a
/// foldable opened flat (Tailwind `fold:` / `short:` and `useFoldTwoPane()`, obj
/// 902317) and pads by `env(safe-area-inset-*)` (obj 902333). So the shell does
/// only three things:
///   1. the web view runs edge to edge (`contentInset: never` in the Capacitor
///      config, `.ignoresSafeArea()` in App.swift) so those `env()` values are the
///      real hardware insets, not zero;
///   2. it paints the Calm canvas colour behind the page, so a fold, unfold or
///      rotation never flashes white while WebKit re-lays the page out;
///   3. after every size change it tells the page once, with the new size and
///      insets (`ok-native-resize`), so the page can re-measure anything it cached.
final class OperationKitBridgeViewController: CAPBridgeViewController {
    private var lastAnnouncedSize: CGSize = .zero

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        let canvas = UIColor(named: "LaunchBackground") ?? UIColor.systemBackground
        view.backgroundColor = canvas
        webView?.backgroundColor = canvas
        webView?.scrollView.backgroundColor = canvas
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
        // A sideways swipe is the web app's own gesture (drawers, two-pane lists),
        // never WebKit's history navigation.
        webView?.allowsBackForwardNavigationGestures = false
    }

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: nil) { [weak self] _ in
            self?.announceResize(force: true)
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        announceResize(force: false)
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        announceResize(force: true)
    }

    private func announceResize(force: Bool) {
        let size = view.bounds.size
        guard size.width > 0, size.height > 0 else { return }
        if !force && size == lastAnnouncedSize { return }
        lastAnnouncedSize = size
        let insets = view.safeAreaInsets
        // The detail is JavaScript source, so its numbers must use "." whatever
        // the phone's region is: a plain String(format:) follows the current
        // locale and writes "390,0" on a de_DE / fr_FR iPhone, which is a
        // syntax error and the resize event never fires (audit F14).
        let detail = String(
            format: "{width:%.1f,height:%.1f,top:%.1f,right:%.1f,bottom:%.1f,left:%.1f}",
            locale: Locale(identifier: "en_US_POSIX"),
            size.width, size.height, insets.top, insets.right, insets.bottom, insets.left
        )
        webView?.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('ok-native-resize',{detail:\(detail)}))",
            completionHandler: nil
        )
    }
}
