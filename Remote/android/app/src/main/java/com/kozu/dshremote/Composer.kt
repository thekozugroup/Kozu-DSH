package com.kozu.dshremote

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.speech.RecognizerIntent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider

/** Where a message is written: a pill, and a card as soon as someone writes in it. `thread` is null for a new one. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun Composer(desk: Desk, thread: String?, placeholder: String, model: Choice?, isRunning: Boolean = false, project: Project? = null, picksProject: Boolean = false, opened: (String) -> Unit = {}) {
    val colors = MaterialTheme.colorScheme
    val draft = desk.draft(thread)
    var isFocused by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    val hasKeyboard = WindowInsets.isImeVisible
    // Putting the keyboard away closes the card, too.
    LaunchedEffect(hasKeyboard) { if (!hasKeyboard) focus.clearFocus() }
    var sheet by rememberSaveable { mutableStateOf<String?>(null) }
    val isOpen = isFocused || !draft.isEmpty
    val send = {
        if (project != null) draft.project = project.id
        desk.send(thread, opened)
    }
    val add = @Composable { RoundButton(Icons.Plus, "Add to the message", { sheet = "add" }, color = colors.surfaceContainer, size = 38) }
    val finish = @Composable {
        val speak = rememberSpeech(draft)
        if (speak != null && draft.text.text.isEmpty()) RoundButton(Icons.Mic, "Speak", speak, color = Color.Transparent, size = 38)
        when {
            draft.isSending -> Box(Modifier.size(48.dp), Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp), colors.onSurface, 2.dp) }
            isRunning && draft.isEmpty && thread != null -> RoundButton(Icons.Stop, "Stop", { desk.stop(thread) }, color = colors.inverseSurface, tint = colors.inverseOnSurface, size = 38)
            else -> RoundButton(Icons.Send, "Send", send, color = colors.inverseSurface, tint = colors.inverseOnSurface, isEnabled = !draft.isEmpty, size = 38)
        }
    }
    Surface(Modifier.widthIn(max = 720.dp).fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 10.dp), RoundedCornerShape(28.dp), colors.raised, shadowElevation = 5.dp) {
        Column(Modifier.animateContentSize().padding(4.dp)) {
            if (draft.attachments.isNotEmpty()) Row(Modifier.horizontalScroll(rememberScrollState()).padding(8.dp), Arrangement.spacedBy(8.dp)) {
                for (attachment in draft.attachments) Attached(attachment, !draft.isSending) {
                    draft.attachments.remove(attachment)
                    attachment.discard()
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (!isOpen) add()
                // It stays in one place of the layout, or it would lose the keyboard when the pill opens.
                BasicTextField(
                    draft.text, { if (!draft.isSending) draft.text = it },
                    Modifier.weight(1f).onFocusChanged { isFocused = it.isFocused }.heightIn(min = 48.dp, max = 220.dp).padding(horizontal = if (isOpen) 14.dp else 6.dp, vertical = 12.dp)
                        .semantics { contentDescription = placeholder },
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface),
                    keyboardOptions = KeyboardOptions(KeyboardCapitalization.Sentences),
                    cursorBrush = SolidColor(colors.primary),
                    decorationBox = { field ->
                        Box(contentAlignment = Alignment.CenterStart) {
                            if (draft.text.text.isEmpty()) Text(placeholder, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            field()
                        }
                    },
                )
                if (!isOpen) finish()
            }
            if (isOpen) Row(verticalAlignment = Alignment.CenterVertically) {
                add()
                Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()), Arrangement.spacedBy(6.dp)) {
                    if (picksProject) Chip((desk.projects.find { it.id == draft.project } ?: desk.projects.firstOrNull())?.title ?: "Workspace", { sheet = "project" }, Icons.Folder, opens = true)
                    val chosen = draft.model ?: model
                    Chip(desk.nameOf(chosen) ?: "Model", { sheet = "model" }, more = chosen?.effort?.let { "| ${it.replaceFirstChar(Char::uppercase)}" }, opens = true)
                }
                finish()
            }
        }
    }
    val close = { sheet = null }
    when (sheet) {
        "add" -> AddSheet(desk, draft, close)
        "model" -> ModelSheet(desk, draft.model ?: model, { if (thread == null) draft.model = it else desk.choose(thread, it) }, close)
        "project" -> ProjectSheet(desk, draft, close)
    }
}

@Composable
private fun Attached(attachment: Attachment, isRemovable: Boolean, remove: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Box {
        if (attachment.preview != null) {
            Image(attachment.preview, attachment.name, Modifier.size(72.dp).clip(RoundedCornerShape(14.dp)), contentScale = ContentScale.Crop)
        } else {
            Row(Modifier.heightIn(min = 72.dp).widthIn(max = 200.dp).background(colors.surfaceContainer, RoundedCornerShape(14.dp)).padding(start = 12.dp, end = 40.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                Icon(Icons.File, null, Modifier.size(20.dp), colors.onSurfaceVariant)
                Text(attachment.name, style = MaterialTheme.typography.labelLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        if (isRemovable) Box(Modifier.align(Alignment.TopEnd).size(36.dp).clickable(onClickLabel = "Remove ${attachment.name}", role = Role.Button, onClick = remove), Alignment.Center) {
            Box(Modifier.size(22.dp).background(colors.inverseSurface, CircleShape), Alignment.Center) { Icon(Icons.Close, "Remove ${attachment.name}", Modifier.size(13.dp), colors.inverseOnSurface) }
        }
    }
}

/** The phone's own speech recognition. Null where there is none. */
@Composable
private fun rememberSpeech(draft: Draft): (() -> Unit)? {
    val context = LocalContext.current
    val intent = remember { Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM) }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.let(draft::add)
    }
    val isThere = remember { intent.resolveActivity(context.packageManager) != null }
    return if (isThere) ({ launcher.launch(intent) }) else null
}

// ---- Sheets ----

/** A card that floats above the lower edge. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Sheet(title: String, close: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    ModalBottomSheet(close, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Color.Transparent, dragHandle = null) {
        Surface(Modifier.padding(start = 10.dp, end = 10.dp, bottom = 10.dp).navigationBarsPadding(), RoundedCornerShape(32.dp), colors.surface) {
            Column(Modifier.fillMaxWidth().padding(bottom = 16.dp)) {
                Row(Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    RoundButton(Icons.Close, "Close", close, color = colors.surfaceContainer)
                    Text(title, Modifier.weight(1f).semantics { heading() }, textAlign = androidx.compose.ui.text.style.TextAlign.Center, style = MaterialTheme.typography.titleMedium)
                    Spacer(Modifier.size(48.dp))
                }
                content()
            }
        }
    }
}

@Composable
private fun AddSheet(desk: Desk, draft: Draft, close: () -> Unit) {
    val context = LocalContext.current
    val taken: (List<Uri>) -> Unit = {
        if (it.isNotEmpty()) desk.attachTo(draft, it)
        close()
    }
    var photo by rememberSaveable { mutableStateOf<Uri?>(null) }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { isTaken -> taken(listOfNotNull(photo.takeIf { isTaken })) }
    val takePhoto = {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", photoFile(context))
        photo = uri
        runCatching { camera.launch(uri) }.onFailure { desk.notice = "There is no camera app on this phone" }
        Unit
    }
    // Android asks for it because pairing uses the camera, too.
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { if (it) takePhoto() else desk.notice = "Allow the camera in the settings of this app to take photos" }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(10), taken)
    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments(), taken)
    Sheet("Add to the message", close) {
        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), Arrangement.spacedBy(10.dp)) {
            Tile("Camera", Icons.Camera, Modifier.weight(1f)) {
                if (context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) takePhoto() else permission.launch(Manifest.permission.CAMERA)
            }
            Tile("Photos", Icons.Photo, Modifier.weight(1f)) { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }
            Tile("Files", Icons.File, Modifier.weight(1f)) { files.launch(arrayOf("*/*")) }
        }
    }
}

@Composable
private fun Tile(text: String, icon: ImageVector, modifier: Modifier, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Column(modifier.clip(RoundedCornerShape(20.dp)).background(colors.surfaceContainer).clickable(role = Role.Button, onClick = onClick).padding(vertical = 20.dp), Arrangement.spacedBy(8.dp), Alignment.CenterHorizontally) {
        Icon(icon, null, Modifier.size(26.dp), colors.onSurface)
        Text(text, style = MaterialTheme.typography.labelLarge)
    }
}

@Composable
private fun ProjectSheet(desk: Desk, draft: Draft, close: () -> Unit) = Sheet("Workspace", close) {
    val chosen = draft.project ?: desk.projects.firstOrNull()?.id
    LazyColumn(Modifier.heightIn(max = 420.dp)) {
        items(desk.projects, { it.id }) { project ->
            val device = desk.deviceOf(project)
            Pick(project.title, device?.name ?: desk.home?.name, project.id == chosen, Icons.device(device?.icon)) {
                draft.project = project.id
                close()
            }
        }
        if (desk.projects.isEmpty()) item { Empty("Add a workspace in DSH on your Mac first.") }
    }
}

@Composable
private fun Pick(title: String, subtitle: String?, isSelected: Boolean, icon: ImageVector? = null, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp).clip(RoundedCornerShape(20.dp)).background(if (isSelected) colors.surfaceContainer else Color.Transparent)
            .clickable(role = Role.RadioButton, onClick = onClick).semantics { selected = isSelected }.padding(horizontal = 16.dp, vertical = 12.dp),
        Arrangement.spacedBy(12.dp), Alignment.CenterVertically,
    ) {
        if (icon != null) Icon(icon, null, Modifier.size(20.dp), colors.onSurfaceVariant)
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = if (isSelected) FontWeight.SemiBold else null)
            if (subtitle != null) Text(subtitle, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (isSelected) Icon(Icons.Check, null, Modifier.size(20.dp), colors.onSurface)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ModelSheet(desk: Desk, current: Choice?, pick: (Choice) -> Unit, close: () -> Unit) = Sheet("Model", close) {
    var chosen by remember { mutableStateOf(current) }
    val choose = { choice: Choice ->
        chosen = choice
        pick(choice)
    }
    LazyColumn(Modifier.weight(1f, fill = false).heightIn(max = 420.dp)) {
        for (group in desk.groups) {
            item(group.provider) { Heading(group.name) }
            items(group.models, { "${group.provider} ${it.id}" }) { model ->
                Pick(model.name, model.description, chosen?.provider == group.provider && chosen?.model == model.id) { choose(Choice(group.provider, model.id, model.effort)) }
            }
        }
        if (desk.groups.isEmpty()) item { Empty("Your Mac has not told its models yet.") }
    }
    val efforts = desk.groups.find { it.provider == chosen?.provider }?.models?.find { it.id == chosen?.model }?.efforts.orEmpty()
    if (efforts.isNotEmpty()) {
        Heading("Effort")
        FlowRow(Modifier.padding(horizontal = 16.dp), Arrangement.spacedBy(8.dp), Arrangement.spacedBy(8.dp)) {
            for ((id, name) in efforts) Chip(name, { choose(chosen!!.copy(effort = id)) }, isSelected = id == chosen?.effort)
        }
    }
}
