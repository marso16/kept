package com.marcelinokeyrouz.kept;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    /** Kept is on screen; notifications are not needed then. */
    private static volatile boolean visible;

    static boolean isVisible() {
        return visible;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(KeptPushPlugin.class);
        registerPlugin(KeptSharePlugin.class);
        registerPlugin(KeptSecurePlugin.class);
        registerPlugin(KeptFilesPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onResume() {
        super.onResume();
        visible = true;
    }

    @Override
    public void onPause() {
        visible = false;
        super.onPause();
    }
}
