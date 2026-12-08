package com.hsong.liancode.mobile.ui.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.hsong.liancode.mobile.ui.theme.MonoStyle

/**
 * 轻量 markdown 渲染:代码块(```)、行内 `code`、**粗体**。
 * 引擎输出以纯文本为主,这里保证代码和重点清晰可读,不求全量 markdown。
 */

private val INLINE_CODE = Regex("`([^`\\n]+)`")
private val BOLD = Regex("\\*\\*([^*\\n]+)\\*\\*")

private fun annotateInline(text: String, codeStyle: SpanStyle, boldStyle: SpanStyle): AnnotatedString =
    buildAnnotatedString {
        // 先切行内代码,再对普通段做粗体
        val segments = mutableListOf<Pair<String, Boolean>>() // (text, isCode)
        var cursor = 0
        for (match in INLINE_CODE.findAll(text)) {
            if (match.range.first > cursor) segments.add(text.substring(cursor, match.range.first) to false)
            segments.add(match.groupValues[1] to true)
            cursor = match.range.last + 1
        }
        if (cursor < text.length) segments.add(text.substring(cursor) to false)
        for ((segment, isCode) in segments) {
            if (isCode) {
                append(segment)
                addStyle(codeStyle, length - segment.length, length)
            } else {
                var boldCursor = 0
                for (bold in BOLD.findAll(segment)) {
                    if (bold.range.first > boldCursor) append(segment.substring(boldCursor, bold.range.first))
                    append(bold.groupValues[1])
                    addStyle(boldStyle, length - bold.groupValues[1].length, length)
                    boldCursor = bold.range.last + 1
                }
                if (boldCursor < segment.length) append(segment.substring(boldCursor))
            }
        }
    }

/** 富文本正文:代码块 + 行内样式 */
@Composable
fun RichText(text: String, modifier: Modifier = Modifier) {
    val codeBackground = MaterialTheme.colorScheme.surfaceVariant
    val inlineCodeStyle = SpanStyle(fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace, background = codeBackground)
    val boldStyle = SpanStyle(fontWeight = FontWeight.Bold)

    Column(modifier.fillMaxWidth()) {
        parseBlocks(text).forEach { block ->
            when (block) {
                is Block.Code -> if (block.lines.isNotEmpty()) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(vertical = 4.dp)
                            .background(codeBackground, MaterialTheme.shapes.small),
                    ) {
                        Column(
                            Modifier
                                .horizontalScroll(rememberScrollState())
                                .heightIn(max = 260.dp)
                                .verticalScroll(rememberScrollState())
                                .padding(10.dp),
                        ) {
                            block.lines.forEach { line -> Text(line, style = MonoStyle) }
                        }
                    }
                }

                is Block.Para -> Text(
                    annotateInline(block.text, inlineCodeStyle, boldStyle),
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
        }
    }
}

private sealed class Block {
    data class Para(val text: String) : Block()
    data class Code(val lines: List<String>) : Block()
}

private fun parseBlocks(text: String): List<Block> {
    val blocks = mutableListOf<Block>()
    var codeBuffer: MutableList<String>? = null
    for (line in text.split("\n")) {
        val fence = line.trimStart().startsWith("```")
        if (fence) {
            if (codeBuffer != null) {
                blocks.add(Block.Code(codeBuffer.toList()))
                codeBuffer = null
            } else {
                codeBuffer = mutableListOf()
            }
            continue
        }
        val buffer = codeBuffer
        if (buffer != null) {
            buffer.add(line)
        } else if (line.isNotBlank()) {
            blocks.add(Block.Para(line))
        }
    }
    codeBuffer?.let { if (it.isNotEmpty()) blocks.add(Block.Code(it.toList())) }
    return blocks
}
