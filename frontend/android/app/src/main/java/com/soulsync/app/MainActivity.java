package com.soulsync.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.os.Build;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(MusicControlsPlugin.class);
        super.onCreate(savedInstanceState);
        createAnnouncementsChannel();
    }

    private void createAnnouncementsChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                "soulsync_announcements",
                "Announcements",
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription("Updates, new features, and announcements from SoulSync");
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }
}
