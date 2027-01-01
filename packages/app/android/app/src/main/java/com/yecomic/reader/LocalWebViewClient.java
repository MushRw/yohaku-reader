package com.yecomic.reader;

import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;

/**
 * Serves the Android local library's page bytes at the app origin.
 *
 * Only the `/__yecomic/local/` prefix is claimed; every other request — app
 * assets, CapacitorHttp's proxy, the dev server — still goes through
 * Capacitor's original handler unchanged.
 */
public class LocalWebViewClient extends BridgeWebViewClient {

    private final LocalLibraryPlugin local;

    public LocalWebViewClient(Bridge bridge, LocalLibraryPlugin local) {
        super(bridge);
        this.local = local;
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        if (local != null) {
            WebResourceResponse response = local.serve(request.getUrl());
            if (response != null) return response;
        }
        return super.shouldInterceptRequest(view, request);
    }
}
