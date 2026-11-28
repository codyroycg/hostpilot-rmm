package com.hostpilot.agent;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Notification buttons (Stop on the locate sound). */
public class ActionReceiver extends BroadcastReceiver {
    static final String STOP_RING = "com.hostpilot.agent.STOP_RING";

    @Override
    public void onReceive(Context c, Intent intent) {
        if (STOP_RING.equals(intent.getAction())) Commands.stopRing(c.getApplicationContext());
    }
}
