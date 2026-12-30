package com.kozu.dshremote

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// ---- Colours and type ----

private val Light = lightColorScheme(
    background = Color(0xFFEDEDEB), onBackground = Color(0xFF1B1B1A),
    surface = Color.White, onSurface = Color(0xFF1B1B1A), onSurfaceVariant = Color(0xFF6B6B67),
    surfaceContainerLowest = Color.White, surfaceContainerLow = Color(0xFFF7F7F5), surfaceContainer = Color(0xFFF1F1EF), surfaceContainerHigh = Color(0xFFE8E8E5), surfaceContainerHighest = Color(0xFFDFDFDB),
    primary = Color(0xFF3F5BE0), onPrimary = Color.White, primaryContainer = Color(0xFFE6EDF9), onPrimaryContainer = Color(0xFF1B1B1A),
    tertiary = Color(0xFFA65300), inverseSurface = Color(0xFF1B1B1A), inverseOnSurface = Color.White,
    error = Color(0xFFB3392B), outline = Color(0xFF8B8B86), outlineVariant = Color(0xFFE2E2DF),
)

private val Dark = darkColorScheme(
    background = Color(0xFF111111), onBackground = Color(0xFFEFEFEC),
    surface = Color(0xFF1C1C1B), onSurface = Color(0xFFEFEFEC), onSurfaceVariant = Color(0xFFA5A5A0),
    surfaceContainerLowest = Color(0xFF2A2A29), surfaceContainerLow = Color(0xFF232322), surfaceContainer = Color(0xFF2F2F2E), surfaceContainerHigh = Color(0xFF3A3A38), surfaceContainerHighest = Color(0xFF454543),
    primary = Color(0xFF9DB0FF), onPrimary = Color(0xFF14204F), primaryContainer = Color(0xFF2A3350), onPrimaryContainer = Color(0xFFEFEFEC),
    tertiary = Color(0xFFFFB878), inverseSurface = Color(0xFFEFEFEC), inverseOnSurface = Color(0xFF1B1B1A),
    error = Color(0xFFFF9A8C), outline = Color(0xFF7D7D78), outlineVariant = Color(0xFF3A3A38),
)

/** What floats: round buttons, the composer. */
val ColorScheme.raised get() = surfaceContainerLowest

private val Type = Typography().run {
    copy(
        displaySmall = displaySmall.copy(fontFamily = FontFamily.Serif, fontSize = 30.sp, lineHeight = 38.sp),
        titleLarge = titleLarge.copy(fontSize = 20.sp, fontWeight = FontWeight.SemiBold),
        bodyLarge = bodyLarge.copy(lineHeight = 25.sp, letterSpacing = 0.1.sp),
    )
}

val Mono = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 19.sp)

@Composable
fun Look(content: @Composable () -> Unit) = MaterialTheme(if (isSystemInDarkTheme()) Dark else Light, typography = Type, content = content)

// ---- Icons ----

object Icons {
    private fun icon(path: String, width: Float = 1.7f, isFilled: Boolean = false): ImageVector = ImageVector.Builder(defaultWidth = 24.dp, defaultHeight = 24.dp, viewportWidth = 24f, viewportHeight = 24f)
        .addPath(addPathNodes(path), fill = if (isFilled) SolidColor(Color.Black) else null, stroke = SolidColor(Color.Black), strokeLineWidth = width, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round)
        .build()

    val Menu = icon("M4 8.5h16M4 15.5h10")
    val Back = icon("M15 5l-7 7 7 7")
    val Close = icon("M6 6l12 12M18 6L6 18")
    val Plus = icon("M12 5v14M5 12h14")
    val Search = icon("M4 10.8a6.8 6.8 0 1 0 13.6 0a6.8 6.8 0 1 0-13.6 0M15.8 15.8l4.7 4.7")
    val More = icon("M12 5.5v.01M12 12v.01M12 18.5v.01", 2.6f)
    val Send = icon("M12 19V5.5M6 11.2l6-6 6 6", 2f)
    val Stop = icon("M8 8h8v8H8z", 2f, isFilled = true)
    val Down = icon("M6.5 9.5l5.5 5.5 5.5-5.5")
    val Right = icon("M9.5 6l6 6-6 6")
    val Check = icon("M5 12.5l4.5 4.5L19 7.5", 2f)
    val Chat = icon("M20.5 11.5c0 4.1-3.8 7.5-8.5 7.5-1.1 0-2.2-.2-3.2-.5L4 20l1.4-3.9c-1.2-1.3-1.9-2.9-1.9-4.6C3.5 7.4 7.3 4 12 4s8.5 3.4 8.5 7.5z")
    val Folder = icon("M3.5 7a2 2 0 0 1 2-2h3.8l2.2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z")
    val Terminal = icon("M3.5 6.5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2zM7.5 9.5l3 2.5-3 2.5M13 15h3.5")
    val Question = icon("M3.5 12a8.5 8.5 0 1 0 17 0a8.5 8.5 0 1 0-17 0M9.6 9.7a2.45 2.45 0 1 1 3.6 2.2c-.8.4-1.2.9-1.2 1.7M12 16.6v.01")
    val Copy = icon("M9 9.5a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 20 9.5v8.5a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 9 18zM5.5 15.5A1.5 1.5 0 0 1 4 14V6a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 15 6")
    val Camera = icon("M4 8.5a2 2 0 0 1 2-2h2l1.5-2h5l1.5 2h2a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM8.8 12.7a3.2 3.2 0 1 0 6.4 0a3.2 3.2 0 1 0-6.4 0")
    val Photo = icon("M4 6.5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM4.5 16.5L9 12l3.5 3.5L15 13l4.5 4.2M15 8.8v.01")
    val File = icon("M6 5.5a2 2 0 0 1 2-2h5.5l5 5v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2zM13.3 3.8v4.9h5")
    val Pin = icon("M9 4.5h6l-.8 5.5 2.8 3v1.5H7V13l2.8-3zM12 14.5V20")
    val Archive = icon("M4 5h16v4.5H4zM5.5 9.5v8A1.5 1.5 0 0 0 7 19h10a1.5 1.5 0 0 0 1.5-1.5v-8M10 13h4")
    val Edit = icon("M5 19l1-4L16 5l3 3L9 18z")
    val New = icon("M11.5 5H7a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4.5M10 14l.7-3 6.8-6.8 2.3 2.3L13 13.3z")
    val Scan = icon("M4 8.5V6a2 2 0 0 1 2-2h2.5M15.5 4H18a2 2 0 0 1 2 2v2.5M20 15.5V18a2 2 0 0 1-2 2h-2.5M8.5 20H6a2 2 0 0 1-2-2v-2.5M8.5 9h2v2h-2zM13.5 9h2v2h-2zM8.5 14h2v2h-2zM14 14.5l1.5 1.5")
    val Computer = icon("M4 6a1.5 1.5 0 0 1 1.5-1.5h13A1.5 1.5 0 0 1 20 6v8.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 14.5zM8.5 19.5h7")
    private val Database = icon("M5 6.5c0-1.4 3.1-2.5 7-2.5s7 1.1 7 2.5S15.9 9 12 9 5 7.9 5 6.5zM5 6.5v11C5 18.9 8.1 20 12 20s7-1.1 7-2.5v-11M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5")
    private val Globe = icon("M3.5 12a8.5 8.5 0 1 0 17 0a8.5 8.5 0 1 0-17 0M3.5 12h17M12 3.5c2.5 2.3 3.6 5.2 3.6 8.5S14.5 18.2 12 20.5C9.5 18.2 8.4 15.3 8.4 12S9.5 5.8 12 3.5z")
    private val Nodes = icon("M9.8 6.2a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0M3.8 17.5a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0M15.8 17.5a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0M12 8.4v4.6M7.6 15.9L12 13l4.4 2.9")
    private val Cube = icon("M12 3.5l7.5 4.2v8.6L12 20.5l-7.5-4.2V7.7zM4.5 7.7L12 12l7.5-4.3M12 12v8.5")

    /** shortcut: the few icons of DSH's set that are likely for a computer, draw the others when someone misses one. */
    fun device(name: String?) = when {
        name == null -> Computer
        "terminal" in name || "code" in name -> Terminal
        "data" in name -> Database
        "globe" in name -> Globe
        "hub" in name -> Nodes
        "cube" in name || "package" in name -> Cube
        else -> Computer
    }
}

// ---- Pieces that several screens use ----

/** A round button. Touch reaches a little further than what is drawn. */
@Composable
fun RoundButton(icon: ImageVector, label: String, onClick: () -> Unit, modifier: Modifier = Modifier, color: Color = MaterialTheme.colorScheme.raised, tint: Color = MaterialTheme.colorScheme.onSurface, isEnabled: Boolean = true, size: Int = 44) {
    Box(modifier.size(48.dp).clip(CircleShape).clickable(isEnabled, label, androidx.compose.ui.semantics.Role.Button, onClick), Alignment.Center) {
        Box(Modifier.size(size.dp).alpha(if (isEnabled) 1f else 0.35f).background(color, CircleShape), Alignment.Center) { Icon(icon, label, Modifier.size(22.dp), tint) }
    }
}

/** Two buttons that belong together. */
@Composable
fun ButtonPair(content: @Composable RowScope.() -> Unit) = Surface(shape = CircleShape, color = MaterialTheme.colorScheme.raised) { Row(content = content) }

/** The black button that a screen is about, or a quiet one beside it. */
@Composable
fun WideButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, isMain: Boolean = true, isEnabled: Boolean = true) {
    val colors = MaterialTheme.colorScheme
    Box(
        modifier.heightIn(min = 48.dp).clip(CircleShape).alpha(if (isEnabled) 1f else 0.4f).background(if (isMain) colors.inverseSurface else colors.surfaceContainer)
            .clickable(isEnabled, role = androidx.compose.ui.semantics.Role.Button, onClick = onClick).padding(horizontal = 20.dp, vertical = 12.dp),
        Alignment.Center,
    ) { Text(text, color = if (isMain) colors.inverseOnSurface else colors.onSurface, style = MaterialTheme.typography.labelLarge) }
}

@Composable
fun Chip(text: String, onClick: () -> Unit, icon: ImageVector? = null, modifier: Modifier = Modifier, isSelected: Boolean = false, more: String? = null, opens: Boolean = false) {
    val colors = MaterialTheme.colorScheme
    val tint = if (isSelected) colors.inverseOnSurface else colors.onSurface
    Row(
        modifier.heightIn(min = 40.dp).clip(CircleShape).background(if (isSelected) colors.inverseSurface else colors.surfaceContainer)
            .clickable(role = androidx.compose.ui.semantics.Role.Button, onClick = onClick).padding(horizontal = 14.dp),
        Arrangement.spacedBy(6.dp), Alignment.CenterVertically,
    ) {
        if (icon != null) Icon(icon, null, Modifier.size(17.dp), tint)
        Text(text, Modifier.widthIn(max = 150.dp), tint, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (more != null) Text(more, color = colors.onSurfaceVariant, style = MaterialTheme.typography.labelLarge, maxLines = 1)
        if (opens) Icon(Icons.Down, null, Modifier.size(15.dp), colors.onSurfaceVariant)
    }
}

@Composable
fun Dot(color: Color, isPulsing: Boolean = false, meaning: String? = null) {
    val strength = if (!isPulsing) 1f else {
        val pulse by rememberInfiniteTransition().animateFloat(1f, 0.25f, infiniteRepeatable(tween(800, easing = LinearEasing), RepeatMode.Reverse))
        pulse
    }
    Box(Modifier.size(8.dp).alpha(strength).background(color, CircleShape).then(if (meaning == null) Modifier else Modifier.semantics { contentDescription = meaning }))
}

@Composable
fun Heading(text: String) = Text(text, Modifier.padding(start = 20.dp, end = 20.dp, top = 20.dp, bottom = 6.dp), MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.labelLarge)

/** What stands where there is nothing yet. */
@Composable
fun Empty(text: String) = Text(
    text, Modifier.fillMaxWidth().padding(horizontal = 40.dp, vertical = 48.dp), MaterialTheme.colorScheme.onSurfaceVariant,
    textAlign = androidx.compose.ui.text.style.TextAlign.Center, style = MaterialTheme.typography.bodyMedium,
)

/** Every screen: a grey strip with round buttons, and a sheet below it. `content` is told how much of its lower end `bottom` covers. */
@Composable
fun Stage(title: String, subtitle: String? = null, start: @Composable () -> Unit, end: @Composable RowScope.() -> Unit = {}, bottom: @Composable ColumnScope.() -> Unit = {}, content: @Composable BoxScope.(PaddingValues) -> Unit) {
    val colors = MaterialTheme.colorScheme
    var covered by remember { mutableIntStateOf(0) }
    Column(Modifier.fillMaxSize().background(colors.background).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            start()
            Column(Modifier.weight(1f)) {
                Text(title, color = colors.onBackground, style = if (subtitle == null) MaterialTheme.typography.titleLarge else MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (subtitle != null) Text(subtitle, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            end()
        }
        Surface(Modifier.weight(1f).fillMaxWidth(), RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp), colors.surface) {
            Box(Modifier.imePadding()) {
                content(PaddingValues(top = 8.dp, bottom = with(LocalDensity.current) { covered.toDp() } + 8.dp))
                Column(
                    Modifier.align(Alignment.BottomCenter).fillMaxWidth().onSizeChanged { covered = it.height }
                        .background(Brush.verticalGradient(0f to colors.surface.copy(alpha = 0f), 0.25f to colors.surface))
                        .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)).padding(top = 16.dp),
                    horizontalAlignment = Alignment.CenterHorizontally, content = bottom,
                )
            }
        }
    }
}
