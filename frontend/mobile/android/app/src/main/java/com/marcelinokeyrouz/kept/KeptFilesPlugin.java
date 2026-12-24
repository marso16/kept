package com.marcelinokeyrouz.kept;

import android.app.DownloadManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Saves files to Downloads/Kept. Files are end-to-end encrypted, so the app
 * opens them itself and hands the bytes over (save); download() fetches a
 * link with Android's download manager, for files stored readable.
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

    private static String safeName(String name) {
        // No folders or odd characters in the saved name.
        String safe = name.replaceAll("[\\\\/:*?\"<>|\\u0000-\\u001f]", "_").trim();
        return safe.isEmpty() ? "file" : safe;
    }

    /** Writes bytes (base64) the app already opened to Downloads/Kept. */
    @PluginMethod
    public void save(PluginCall call) {
        String data = call.getString("data");
        String name = safeName(call.getString("name", "file"));
        String mime = call.getString("mime", "application/octet-stream");
        if (data == null) {
            call.reject("Nothing to save.");
            return;
        }
        byte[] bytes;
        try {
            bytes = Base64.decode(data, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("That file could not be read.");
            return;
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentResolver resolver = getContext().getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                values.put(MediaStore.Downloads.MIME_TYPE, mime);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Kept");
                values.put(MediaStore.Downloads.IS_PENDING, 1);
                Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new IOException("no place to save");
                try (OutputStream out = resolver.openOutputStream(uri)) {
                    if (out == null) throw new IOException("no place to save");
                    out.write(bytes);
                }
                values.clear();
                values.put(MediaStore.Downloads.IS_PENDING, 0);
                resolver.update(uri, values, null, null);
            } else {
                File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "Kept");
                if (!dir.isDirectory() && !dir.mkdirs()) {
                    // Without access to Downloads: the app's own folder instead.
                    dir = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                }
                try (FileOutputStream out = new FileOutputStream(new File(dir, name))) {
                    out.write(bytes);
                }
            }
            call.resolve();
        } catch (IOException | SecurityException e) {
            call.reject("Could not save " + name + ": " + e.getMessage());
        }
    }
}
