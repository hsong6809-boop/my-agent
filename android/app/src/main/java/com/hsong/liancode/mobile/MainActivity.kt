package com.hsong.liancode.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.hsong.liancode.mobile.ui.AppRoot
import com.hsong.liancode.mobile.ui.theme.LiMobileTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // 桌面端二维码 / 外部深链 liancode://pair?...
        val deepLink = intent?.data?.toString()
        setContent {
            LiMobileTheme {
                AppRoot(deepLink = deepLink)
            }
        }
    }
}
