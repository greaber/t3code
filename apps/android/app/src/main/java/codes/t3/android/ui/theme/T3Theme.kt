package codes.t3.android.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

object T3Colors {
    val Background = Color(0xFF0B0C0F)
    val Surface = Color(0xFF12141A)
    val SurfaceElevated = Color(0xFF191C24)
    val SurfaceHover = Color(0xFF222633)
    val Border = Color(0xFF262B38)
    val Foreground = Color(0xFFF3F4F6)
    val Muted = Color(0xFF9CA3AF)
    val Subtle = Color(0xFF6B7280)
    val Accent = Color(0xFF34D399) // Emerald
    val AccentSurface = Color(0xFF0F2B22)
    val Info = Color(0xFF60A5FA)
    val InfoSurface = Color(0xFF11223A)
    val Warning = Color(0xFFFBBF24)
    val WarningSurface = Color(0xFF2D230D)
    val Destructive = Color(0xFFF87171)
    val DestructiveSurface = Color(0xFF2F1418)
    val CodeBackground = Color(0xFF0E1015)
    val DiffAddBg = Color(0xFF0E2A1E)
    val DiffAddText = Color(0xFF6EE7B7)
    val DiffDelBg = Color(0xFF311419)
    val DiffDelText = Color(0xFFFCA5A5)
}

private val T3DarkScheme = darkColorScheme(
    primary = T3Colors.Accent,
    onPrimary = Color(0xFF042016),
    primaryContainer = T3Colors.AccentSurface,
    onPrimaryContainer = T3Colors.Accent,
    secondary = T3Colors.Info,
    onSecondary = Color(0xFF071A33),
    secondaryContainer = T3Colors.SurfaceElevated,
    onSecondaryContainer = T3Colors.Foreground,
    background = T3Colors.Background,
    onBackground = T3Colors.Foreground,
    surface = T3Colors.Surface,
    onSurface = T3Colors.Foreground,
    surfaceVariant = T3Colors.SurfaceElevated,
    onSurfaceVariant = T3Colors.Muted,
    outline = T3Colors.Border,
    outlineVariant = T3Colors.Border,
    error = T3Colors.Destructive,
    onError = Color(0xFF2A090D),
    errorContainer = T3Colors.DestructiveSurface,
    onErrorContainer = T3Colors.Destructive,
)

private val T3Typography = Typography(
    titleLarge = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 20.sp,
        lineHeight = 26.sp,
    ),
    titleMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 16.sp,
        lineHeight = 22.sp,
    ),
    titleSmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 14.sp,
        lineHeight = 20.sp,
    ),
    bodyLarge = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 15.sp,
        lineHeight = 22.sp,
    ),
    bodyMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 14.sp,
        lineHeight = 20.sp,
    ),
    bodySmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 12.sp,
        lineHeight = 16.sp,
    ),
    labelMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 12.sp,
        lineHeight = 16.sp,
    ),
    labelSmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 11.sp,
        lineHeight = 14.sp,
    ),
)

@Composable
fun T3Theme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = T3DarkScheme,
        typography = T3Typography,
        content = content,
    )
}
