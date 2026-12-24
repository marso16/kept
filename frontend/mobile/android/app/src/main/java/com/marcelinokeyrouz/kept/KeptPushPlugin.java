package com.marcelinokeyrouz.kept;

import android.Manifest;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.firebase.messaging.FirebaseMessaging;

/** What the web app asks of Android for notifications (see src/push.ts). */
@CapacitorPlugin(
    name = "KeptPush",
    permissions = { @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }) }
)
public class KeptPushPlugin extends Plugin {
    /** A notification tapped while the app was closed, waiting for the web app. */
    private String launchUrl;
    /** A call answered from the ringing screen while the app was closed. */
    private JSObject launchCall;

    @Override
    public void load() {
        Intent intent = getActivity().getIntent();
        launchUrl = urlOf(intent);
        launchCall = callOf(intent);
        KeptMessagingService.ensureChannel(getContext());
        CallRinger.ensureChannel(getContext());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        JSObject call = callOf(intent);
        if (call != null) {
            notifyListeners("call", call, true);
            return;
        }
        String url = urlOf(intent);
        if (url == null) return;
        JSObject event = new JSObject();
        event.put("url", url);
        notifyListeners("open", event, true);
    }

    /** Answering from the ringing screen or notification; it stops ringing here. */
    private JSObject callOf(Intent intent) {
        if (intent == null) return null;
        String callId = intent.getStringExtra(CallRinger.EXTRA_CALL);
        if (callId == null) return null;
        CallRinger.stop(getContext(), callId);
        JSObject call = new JSObject();
        call.put("callId", callId);
        call.put("video", intent.getBooleanExtra(CallRinger.EXTRA_VIDEO, false));
        call.put("url", intent.getStringExtra(KeptMessagingService.EXTRA_URL));
        // Handled once: a later restart of the app must not answer again.
        intent.removeExtra(CallRinger.EXTRA_CALL);
        return call;
    }

    /** The call answered from the ringing screen that opened the app, once. */
    @PluginMethod
    public void takeLaunchCall(PluginCall call) {
        JSObject result = new JSObject();
        result.put("call", launchCall);
        launchCall = null;
        call.resolve(result);
    }

    /** Whether calls may ring full screen (Android 14 and later ask the person). */
    @PluginMethod
    public void fullScreenStatus(PluginCall call) {
        JSObject result = new JSObject();
        result.put("allowed", CallRinger.canUseFullScreen(getContext()));
        call.resolve(result);
    }

    /** Opens Android's setting for full-screen call alerts. */
    @PluginMethod
    public void openFullScreenSettings(PluginCall call) {
        Intent intent = Build.VERSION.SDK_INT >= 34
            ? new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + getContext().getPackageName()))
            : new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve();
    }

    private static String urlOf(Intent intent) {
        return intent == null ? null : intent.getStringExtra(KeptMessagingService.EXTRA_URL);
    }

    /** "granted", "denied" (turned off in Android settings) or "prompt". */
    @PluginMethod
    public void status(PluginCall call) {
        JSObject result = new JSObject();
        result.put("permission", permission());
        call.resolve(result);
    }

    private String permission() {
        if (Build.VERSION.SDK_INT >= 33) {
            PermissionState state = getPermissionState("notifications");
            if (state == PermissionState.GRANTED) return "granted";
            if (state == PermissionState.DENIED) return "denied";
            return "prompt";
        }
        return NotificationManagerCompat.from(getContext()).areNotificationsEnabled() ? "granted" : "denied";
    }

    /** Asks for permission if needed, then returns this device's Firebase token and key. */
    @PluginMethod
    public void register(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "afterPermission");
            return;
        }
        fetchToken(call);
    }

    @PermissionCallback
    private void afterPermission(PluginCall call) {
        if (getPermissionState("notifications") != PermissionState.GRANTED) {
            call.reject("Notifications are turned off for Kept. Allow them in Android settings, Apps, Kept, Notifications.", "denied");
            return;
        }
        fetchToken(call);
    }

    private void fetchToken(PluginCall call) {
        FirebaseMessaging.getInstance().getToken().addOnCompleteListener(task -> {
            if (!task.isSuccessful() || task.getResult() == null) {
                call.reject("Could not reach Google's notification service. Check the connection and try again.");
                return;
            }
            JSObject result = new JSObject();
            result.put("token", task.getResult());
            result.put("key", KeptPush.encode(KeptPush.key(getContext())));
            call.resolve(result);
        });
    }

    /** Stops notifications on this device: the token and the key are thrown away. */
    @PluginMethod
    public void unregister(PluginCall call) {
        KeptPush.forget(getContext());
        FirebaseMessaging.getInstance().deleteToken().addOnCompleteListener(task -> call.resolve());
    }

    /** The notification that opened the app, once. */
    @PluginMethod
    public void takeLaunchUrl(PluginCall call) {
        JSObject result = new JSObject();
        result.put("url", launchUrl);
        launchUrl = null;
        call.resolve(result);
    }
}
