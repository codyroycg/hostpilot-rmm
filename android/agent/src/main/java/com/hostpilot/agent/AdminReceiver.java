package com.hostpilot.agent;

import android.app.admin.DeviceAdminReceiver;
import android.content.Context;
import android.content.Intent;

/** Device admin with a single policy: lock the screen (see res/xml/device_admin.xml). */
public class AdminReceiver extends DeviceAdminReceiver {
    @Override
    public CharSequence onDisableRequested(Context c, Intent intent) {
        return "Your IT team won't be able to lock this device if it is lost or stolen.";
    }

    @Override
    public void onEnabled(Context c, Intent intent) {
        if (Prefs.enrolled(c)) AgentService.kick(c); // report the new state
    }

    @Override
    public void onDisabled(Context c, Intent intent) {
        if (Prefs.enrolled(c)) AgentService.kick(c);
    }
}
