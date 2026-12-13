package app.hapi.data.api

import app.hapi.protocol.window.MessageReadFailure
import java.io.IOException
import java.net.SocketTimeoutException

/** Classify a failed request before the display string discards its type. */
fun Throwable.asMessageReadFailure(): MessageReadFailure = when (this) {
    is ApiError -> MessageReadFailure.Http(status)
    is RequestTimedOutException, is SocketTimeoutException -> MessageReadFailure.Timeout
    is IOException -> MessageReadFailure.Transport
    else -> MessageReadFailure.Other
}
