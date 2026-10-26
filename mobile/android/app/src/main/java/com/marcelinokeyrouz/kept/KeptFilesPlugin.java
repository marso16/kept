package com.marcelinokeyrouz.kept;

import android.app.DownloadManager;
import android.content.Context;
import android.net.Uri;
import android.os.Environment;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Downloads a file inside the app with Android's download manager: it saves
 * to Downloads/Kept with the usual progress notification, which opens the
 * file when tapped. The link is a short-lived signed one (no session needed).
 */
@CapacitorPlugin(name = "KeptFiles")
public class KeptFilesPlugin extends Plugin {
    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url");
        String name = call.getString("name", "file");
        String mime = call.getString("mime", "application/octet-stream");
        if (url == null || !url.startsWith(KeptPush.SERVER + "/")) {
            call.reject("Only Kept's own files can be downloaded here.");
            return;
        }
        // No folders or odd characters in the saved name.
        String safe = name.replaceAll("[\\\\/:*?\"<>|\\u0000-\\u001f]", "_").trim();
        if (safe.isEmpty()) safe = "file";
        DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url))
            .setTitle(safe)
            .setDescription("Kept")
            .setMimeType(mime)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        try {
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "Kept/" + safe);
        } catch (IllegalStateException | SecurityException e) {
            // Older phones without access to Downloads: the app's own folder instead.
            request.setDestinationInExternalFilesDir(getContext(), Environment.DIRECTORY_DOWNLOADS, safe);
        }
        DownloadManager manager = (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
        long id = manager.enqueue(request);
        JSObject result = new JSObject();
        result.put("id", id);
        call.resolve(result);
    }
}
