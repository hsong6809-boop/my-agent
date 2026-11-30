package com.hsong.liancode.mobile.ui.theme

import android.os.Build
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// ---- 品牌色板:链(lian)· 靛蓝主色 + 柔和功能色 ----

private val IndigoLight = Color(0xFF4A69D9)
private val IndigoDark = Color(0xFF8FA8F7)
private val VioletAccent = Color(0xFF9B7CF5)
private val MintAccent = Color(0xFF3FBF9F)

private val DarkScheme = darkColorScheme(
    primary = IndigoDark,
    onPrimary = Color(0xFF0D1226),
    primaryContainer = Color(0xFF2A3563),
    onPrimaryContainer = Color(0xFFDDE4FF),
    secondary = Color(0xFF9FE8D2),
    onSecondary = Color(0xFF0E2A22),
    secondaryContainer = Color(0xFF1C4A3D),
    onSecondaryContainer = Color(0xFFD3F5E8),
    tertiary = VioletAccent,
    background = Color(0xFF0D0E12),
    onBackground = Color(0xFFE9EAF0),
    surface = Color(0xFF14161C),
    onSurface = Color(0xFFE9EAF0),
    surfaceVariant = Color(0xFF1C1F27),
    onSurfaceVariant = Color(0xFFA2A8B8),
    surfaceContainer = Color(0xFF181B22),
    surfaceContainerHigh = Color(0xFF1F222B),
    outline = Color(0xFF333847),
    outlineVariant = Color(0xFF262A35),
    error = Color(0xFFF0847E),
    onError = Color(0xFF3B0A08),
    errorContainer = Color(0xFF4E1F1C),
    onErrorContainer = Color(0xFFFFDAD6),
)

private val LightScheme = lightColorScheme(
    primary = IndigoLight,
    onPrimary = Color.White,
    primaryContainer = Color(0xFFDDE4FF),
    onPrimaryContainer = Color(0xFF14224F),
    secondary = MintAccent,
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFD3F5E8),
    onSecondaryContainer = Color(0xFF0E3D31),
    tertiary = VioletAccent,
    background = Color(0xFFF6F7FB),
    onBackground = Color(0xFF171922),
    surface = Color.White,
    onSurface = Color(0xFF171922),
    surfaceVariant = Color(0xFFEDF0F7),
    onSurfaceVariant = Color(0xFF5B6170),
    surfaceContainer = Color(0xFFF1F3F9),
    surfaceContainerHigh = Color(0xFFEAEDF5),
    outline = Color(0xFFD9DDE8),
    outlineVariant = Color(0xFFE7EAF2),
    error = Color(0xFFB3261E),
    onError = Color.White,
    errorContainer = Color(0xFFF9DEDC),
    onErrorContainer = Color(0xFF410E0B),
)

/** 渐变笔刷:品牌主视觉,连接屏头部 / 发送按钮使用 */
val BrandGradient = listOf(IndigoLight, VioletAccent)
val BrandGradientDark = listOf(Color(0xFF5B7BE8), Color(0xFF9B7CF5))

private val AppTypography = Typography(
    headlineMedium = TextStyle(fontWeight = FontWeight.Bold, fontSize = 26.sp, lineHeight = 34.sp),
    titleLarge = TextStyle(fontWeight = FontWeight.Bold, fontSize = 20.sp, lineHeight = 28.sp),
    titleMedium = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 16.sp, lineHeight = 22.sp),
    titleSmall = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 14.sp, lineHeight = 20.sp),
    bodyLarge = TextStyle(fontSize = 16.sp, lineHeight = 24.sp),
    bodyMedium = TextStyle(fontSize = 14.sp, lineHeight = 21.sp),
    bodySmall = TextStyle(fontSize = 12.sp, lineHeight = 17.sp),
    labelLarge = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 14.sp),
    labelMedium = TextStyle(fontWeight = FontWeight.Medium, fontSize = 12.sp),
    labelSmall = TextStyle(fontWeight = FontWeight.Medium, fontSize = 11.sp),
)

private val AppShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

/** 等宽字体文本样式(代码/路径/命令) */
val MonoStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 17.sp)

@Composable
fun LiMobileTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    val context = LocalContext.current
    val scheme = when {
        // Android 12+ 动态取色容易冲掉品牌感,统一用自定义色板
        else -> if (darkTheme) DarkScheme else LightScheme
    }
    MaterialTheme(
        colorScheme = scheme,
        typography = AppTypography,
        shapes = AppShapes,
        content = content,
    )
}
