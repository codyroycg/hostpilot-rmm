package com.hostpilot.agent;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Wakes the agent for its next check-in while the device is dozing (or restarts it if Android stopped it). */
public class AlarmReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent intent) {
        if (Prefs.enrolled(c)) AgentService.kick(c);
    }
}
