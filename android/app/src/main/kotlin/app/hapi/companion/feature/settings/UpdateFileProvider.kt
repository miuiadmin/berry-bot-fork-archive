package app.hapi.companion.feature.settings

import androidx.core.content.FileProvider

/**
 * Dedicated [FileProvider] subclass for `${applicationId}.updates` so it does
 * not collide with `${applicationId}.attachments` in the merged manifest.
 */
class UpdateFileProvider : FileProvider()
