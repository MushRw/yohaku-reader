package com.yecomic.reader;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.PluginHandle;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Registered before super so the bridge knows the plugin when it
        // builds the page; the client swap afterwards only claims the local
        // image prefix and delegates everything else back to Capacitor.
        registerPlugin(LocalLibraryPlugin.class);
        super.onCreate(savedInstanceState);
        PluginHandle handle = getBridge().getPlugin("LocalLibrary");
        if (handle != null && handle.getInstance() instanceof LocalLibraryPlugin) {
            getBridge().setWebViewClient(
                new LocalWebViewClient(getBridge(), (LocalLibraryPlugin) handle.getInstance())
            );
        }
    }
}
