package com.alphapi.codexremote

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.ImageDecoder
import android.graphics.PixelFormat
import android.graphics.drawable.Animatable
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.SystemClock
import java.io.File

internal fun decodeTaskImage(file: File): Bitmap? {
    val options = BitmapFactory.Options().apply {
        inJustDecodeBounds = true
        inSampleSize = 1
    }
    BitmapFactory.decodeFile(file.absolutePath, options)
    if (options.outWidth <= 0 || options.outHeight <= 0) return null
    val longest = maxOf(options.outWidth, options.outHeight)
    while ((longest.toLong() + options.inSampleSize - 1) / options.inSampleSize > 2_048) {
        options.inSampleSize *= 2
    }
    options.inJustDecodeBounds = false
    return BitmapFactory.decodeFile(file.absolutePath, options)
}

@Suppress("DEPRECATION")
internal fun decodeTaskGif(file: File): Drawable? = runCatching {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        ImageDecoder.decodeDrawable(ImageDecoder.createSource(file)) { decoder, info, _ ->
            val longest = maxOf(info.size.width, info.size.height)
            if (longest > 2048) decoder.setTargetSampleSize((longest + 2047) / 2048)
        }
    } else {
        // Android 8 has no AnimatedImageDrawable. Movie cannot sample, so bound it first.
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        if (maxOf(bounds.outWidth, bounds.outHeight) > 2048) return null
        android.graphics.Movie.decodeFile(file.absolutePath)?.let(::LegacyGif)
    }
}.getOrNull()

@Suppress("DEPRECATION")
private class LegacyGif(private val movie: android.graphics.Movie) : Drawable(), Animatable {
    private var started: Long? = null
    private val tick = Runnable { invalidateSelf() }

    override fun start() {
        if (started == null) started = SystemClock.uptimeMillis()
        invalidateSelf()
    }
    override fun stop() {
        started = null
        unscheduleSelf(tick)
    }
    override fun isRunning() = started != null
    override fun getIntrinsicWidth() = movie.width()
    override fun getIntrinsicHeight() = movie.height()
    override fun draw(canvas: Canvas) {
        val now = SystemClock.uptimeMillis()
        val duration = movie.duration()
        started?.let { start ->
            if (duration > 0) {
                movie.setTime(((now - start) % duration).toInt())
                scheduleSelf(tick, now + 32)
            }
        }
        movie.draw(canvas, 0f, 0f)
    }
    override fun setAlpha(alpha: Int) = Unit
    override fun setColorFilter(colorFilter: ColorFilter?) = Unit
    @Deprecated("Deprecated in Android")
    override fun getOpacity() = PixelFormat.TRANSLUCENT
}
