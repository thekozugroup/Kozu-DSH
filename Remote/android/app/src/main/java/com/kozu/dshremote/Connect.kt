package com.kozu.dshremote

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.unit.dp

/** The first screen: pair this phone with a Mac. */
@Composable
fun Connect(desk: Desk) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    var isScanning by rememberSaveable { mutableStateOf(false) }
    var hasField by rememberSaveable { mutableStateOf(false) }
    // Not saved: Android would write it to its storage.
    var code by remember { mutableStateOf("") }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { if (it) isScanning = true else hasField = true }
    if (isScanning) {
        BackHandler { isScanning = false }
        Box(Modifier.fillMaxSize().background(Color.Black)) {
            Scanner(Modifier.fillMaxSize(), { desk.notice = it; isScanning = false; hasField = true }) {
                isScanning = false
                desk.pair(it)
            }
            Row(Modifier.fillMaxWidth().safeDrawingPadding().padding(12.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                RoundButton(Icons.Close, "Close", { isScanning = false })
                Text("Point at the code on your Mac", color = Color.White, style = MaterialTheme.typography.titleMedium)
            }
        }
        return
    }
    Column(Modifier.fillMaxSize().background(colors.surface).safeDrawingPadding().verticalScroll(rememberScrollState()).padding(28.dp), Arrangement.spacedBy(24.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
        Icon(painterResource(R.drawable.mark), null, Modifier.size(112.dp), Color.Unspecified)
        Text("Your threads, wherever you are", Modifier.semantics { heading() }, textAlign = androidx.compose.ui.text.style.TextAlign.Center, style = MaterialTheme.typography.displaySmall)
        Column(Modifier.widthIn(max = 420.dp), Arrangement.spacedBy(14.dp)) {
            Step(1, "Turn on Tailscale on this phone, in the same tailnet as your Mac.")
            Step(2, "In DSH on your Mac, open Remote and choose Add phone.")
            Step(3, "Scan the code that it shows.")
        }
        Column(Modifier.widthIn(max = 420.dp).fillMaxWidth(), Arrangement.spacedBy(10.dp), Alignment.CenterHorizontally) {
            if (desk.isPairing) Box(Modifier.heightIn(min = 48.dp), Alignment.Center) { CircularProgressIndicator(Modifier.size(28.dp), colors.onSurface, 2.dp) }
            else {
                WideButton("Scan the code", {
                    if (context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) isScanning = true else permission.launch(Manifest.permission.CAMERA)
                }, Modifier.fillMaxWidth())
                if (hasField) {
                    Entry(code, "Code from your Mac", { code = it }, isSingle = true, keyboard = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Password)) { desk.pair(code) }
                    WideButton("Connect", { desk.pair(code) }, Modifier.fillMaxWidth(), isMain = false, isEnabled = code.isNotBlank())
                } else WideButton("Paste the code instead", { hasField = true }, Modifier.fillMaxWidth(), isMain = false)
            }
        }
    }
}

@Composable
private fun Step(number: Int, text: String) = Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
    Box(Modifier.size(26.dp).background(MaterialTheme.colorScheme.surfaceContainer, CircleShape), Alignment.Center) { Text("$number", style = MaterialTheme.typography.labelLarge) }
    Text(text, style = MaterialTheme.typography.bodyLarge)
}

/** The Mac does not know this phone any more. */
@Composable
fun Removed(desk: Desk) = Column(
    Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface).safeDrawingPadding().padding(28.dp), Arrangement.spacedBy(20.dp, Alignment.CenterVertically), Alignment.CenterHorizontally,
) {
    Text("This phone was removed", Modifier.semantics { heading() }, textAlign = androidx.compose.ui.text.style.TextAlign.Center, style = MaterialTheme.typography.displaySmall)
    Text("${desk.home?.name} does not let it in any more. To use it again, scan a new code.", textAlign = androidx.compose.ui.text.style.TextAlign.Center, style = MaterialTheme.typography.bodyLarge)
    WideButton("Start again", desk::leave)
}
