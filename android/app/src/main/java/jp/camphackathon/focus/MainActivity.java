package jp.camphackathon.focus;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.Objects;

public final class MainActivity extends Activity {
    private static final long MAX_SESSION_MS = 121L * 60_000L;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Runnable releaseTimer = this::finishFocus;
    private WebView webView;
    private Uri endpoint;
    private long focusEndsAt;
    private boolean requestedPinning;
    private boolean pinOnResume;
    private boolean resumed;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        endpoint = Uri.parse(BuildConfig.SERVER_URL);
        webView = new WebView(this);
        webView.setBackgroundColor(Color.rgb(16, 24, 25));
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        webView.getSettings().setAllowFileAccess(false);
        webView.getSettings().setAllowContentAccess(false);
        webView.addJavascriptInterface(new FocusBridge(), "CampFocusAndroid");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !request.isForMainFrame() || !isAppOrigin(request.getUrl());
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showConnectionError();
            }
        });
        ViewGroup root = new android.widget.FrameLayout(this);
        root.setBackgroundColor(Color.rgb(16, 24, 25));
        root.addView(webView, new ViewGroup.LayoutParams(-1, -1));
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return insets;
            });
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                controller.setSystemBarsAppearance(0,
                        WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS |
                        WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
            }
        }
        setContentView(root);
        webView.loadUrl(endpoint.toString());
    }

    private boolean isAppOrigin(Uri url) {
        return Objects.equals(endpoint.getScheme(), url.getScheme())
                && Objects.equals(endpoint.getHost(), url.getHost())
                && endpoint.getPort() == url.getPort();
    }

    private void showConnectionError() {
        ViewGroup root = (ViewGroup) webView.getParent();
        if (root == null || webView.getVisibility() != WebView.VISIBLE) return;
        webView.setVisibility(WebView.GONE);
        LinearLayout message = new LinearLayout(this);
        message.setOrientation(LinearLayout.VERTICAL);
        message.setGravity(android.view.Gravity.CENTER);
        message.setPadding(36, 24, 36, 24);
        TextView label = new TextView(this);
        label.setText("サーバーに接続できませんでした。\nネットワークと接続先を確認してください。");
        label.setGravity(android.view.Gravity.CENTER);
        Button retry = new Button(this);
        retry.setText("再接続");
        retry.setOnClickListener(view -> {
            root.removeView(message);
            webView.setVisibility(WebView.VISIBLE);
            webView.loadUrl(endpoint.toString());
        });
        message.addView(label);
        message.addView(retry);
        root.addView(message, new ViewGroup.LayoutParams(-1, -1));
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        if (focusEndsAt > 0 && SystemClock.elapsedRealtime() >= focusEndsAt) {
            finishFocus();
        } else if (pinOnResume) {
            pinOnResume = false;
            pinFocusScreen();
        }
    }

    @Override
    protected void onPause() {
        resumed = false;
        super.onPause();
    }

    @Override
    public void onBackPressed() {
        if (focusEndsAt <= SystemClock.elapsedRealtime()) super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        finishFocus();
        webView.destroy();
        super.onDestroy();
    }

    private boolean isPinned() {
        ActivityManager activityManager = getSystemService(ActivityManager.class);
        return activityManager.getLockTaskModeState() != ActivityManager.LOCK_TASK_MODE_NONE;
    }

    private void beginFocus(long remainingMs) {
        if (remainingMs <= 0 || remainingMs > MAX_SESSION_MS) return;
        focusEndsAt = SystemClock.elapsedRealtime() + remainingMs;
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        mainHandler.removeCallbacks(releaseTimer);
        mainHandler.postDelayed(releaseTimer, remainingMs);
        if (resumed) pinFocusScreen();
        else pinOnResume = true;
    }

    private void pinFocusScreen() {
        if (focusEndsAt <= SystemClock.elapsedRealtime() || isPinned()) return;
        try {
            startLockTask();
            requestedPinning = true;
        } catch (IllegalStateException | SecurityException ignored) {
            // The timer presents a retry button if Android could not start pinning.
        }
    }

    private void finishFocus() {
        mainHandler.removeCallbacks(releaseTimer);
        focusEndsAt = 0;
        pinOnResume = false;
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (requestedPinning && isPinned()) {
            try {
                stopLockTask();
            } catch (IllegalStateException | SecurityException ignored) {
                // Android may already have released the activity.
            }
        }
        requestedPinning = false;
    }

    public final class FocusBridge {
        @JavascriptInterface
        public void startFocus(long remainingMs) {
            runOnUiThread(() -> beginFocus(remainingMs));
        }

        @JavascriptInterface
        public void finishFocus() {
            runOnUiThread(MainActivity.this::finishFocus);
        }

        @JavascriptInterface
        public boolean isPinned() {
            return MainActivity.this.isPinned();
        }

        @JavascriptInterface
        public void pinAgain() {
            runOnUiThread(MainActivity.this::pinFocusScreen);
        }

        @JavascriptInterface
        public void copyInvite(String code) {
            if (code == null || !code.matches("[A-Z2-9]{6}")) return;
            runOnUiThread(() -> getSystemService(ClipboardManager.class)
                    .setPrimaryClip(ClipData.newPlainText("Camp Focus", code)));
        }
    }
}
