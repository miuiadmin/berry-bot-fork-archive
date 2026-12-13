package app.hapi.data.api

import app.hapi.protocol.window.INITIAL_PAGE_SIZE
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.DeleteMessageRequest
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OptionalField
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class HapiApiWarmAndDeleteTest {

    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(5, TimeUnit.SECONDS)
            .build()
    }

    @After
    fun tearDown() {
        server.shutdown()
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
    }

    private fun pageJson(id: String = "m1", text: String = "hello"): String {
        val response = MessagesResponse(
            messages = listOf(
                DecryptedMessage(
                    id = id,
                    seq = 1L,
                    createdAt = 1000L,
                    invokedAt = OptionalField.Present(1000L),
                    content = buildJsonObject {
                        put("role", "user")
                        putJsonObject("content") {
                            put("type", "text")
                            put("text", text)
                        }
                    },
                ),
            ),
            page = MessagesPage(
                direction = "latest",
                limit = INITIAL_PAGE_SIZE,
                epoch = 1L,
                reset = false,
                nextBeforeSeq = 1L,
                nextBeforeAt = 1000L,
                snapshotHeadSeq = 1L,
                snapshotHeadAt = 1000L,
                hasMore = false,
            ),
        )
        return HapiJson.encodeToString(response)
    }

    @Test
    fun `deleteMessage posts to delete endpoint with mode, expectedEpoch, and dryRun`() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"ok":true,"deletedMessageIds":["m-1","m-2"],"deletedCount":2,"epoch":5,"nativeStrategy":"on-disk","expandedReason":"tool-pair"}"""),
        )
        val api = HapiApi(baseUrl = server.url("/"), client = client)
        val resp = api.deleteMessage(
            sessionId = "sess-1",
            messageId = "m-1",
            request = DeleteMessageRequest(mode = "turn", expectedEpoch = 4L, dryRun = true),
        )

        val recorded = server.takeRequest()
        assertEquals("POST", recorded.method)
        assertEquals("/api/sessions/sess-1/messages/m-1/delete", recorded.path)
        val body = HapiJson.parseToJsonElement(recorded.body.readUtf8()).jsonObject
        assertEquals(JsonPrimitive("turn"), body["mode"])
        assertEquals(JsonPrimitive(4L), body["expectedEpoch"])
        assertEquals(JsonPrimitive(true), body["dryRun"])

        assertTrue(resp.ok)
        assertEquals(listOf("m-1", "m-2"), resp.deletedMessageIds)
        assertEquals(2, resp.deletedCount)
        assertEquals(5L, resp.epoch)
        assertEquals("on-disk", resp.nativeStrategy)
        assertEquals("tool-pair", resp.expandedReason)
    }

    @Test
    fun `unpromoted warm entry is never consumed by direct getMessages while tap-promoted entry is consumed once`() = runBlocking {
        server.enqueue(MockResponse().setBody(pageJson("warm-1", "warm")))
        server.enqueue(MockResponse().setBody(pageJson("direct-2", "direct")))
        server.enqueue(MockResponse().setBody(pageJson("warm-3", "warm-promoted")))
        server.enqueue(MockResponse().setBody(pageJson("fresh-4", "fresh")))

        var now = 1_000_000L
        val api = HapiApi(baseUrl = server.url("/"), client = client, clockMs = { now })
        val query = MessagesQuery.Latest(limit = INITIAL_PAGE_SIZE, minConversation = 1)

        // 1) Warm without prefetchMessages -> direct getMessages MUST discard warm and issue fresh GET
        assertNotNull(api.warmMessages("s1", query, "v1"))
        val direct = api.getMessages("s1", query)
        assertEquals("direct-2", direct.messages.single().id)
        assertEquals(2, server.requestCount)

        // 2) Warm, then promote via prefetchMessages -> getMessages consumes promoted warm once (even past 5s tap TTL within 30s warm TTL)
        assertNotNull(api.warmMessages("s1", query, "v2"))
        now += HapiApi.PREFETCHED_PAGE_TTL_MS + 1_000L
        api.prefetchMessages("s1", query)
        val promoted = api.getMessages("s1", query)
        assertEquals("warm-3", promoted.messages.single().id)
        assertEquals(3, server.requestCount)

        // 3) Second getMessages does not reuse the already-consumed entry
        val after = api.getMessages("s1", query)
        assertEquals("fresh-4", after.messages.single().id)
        assertEquals(4, server.requestCount)
    }

    @Test
    fun `promoted warm entry survives background cancellation and reconcileWarmMessages, and respects original 30s deadline`() = runBlocking {
        val gate = CountDownLatch(1)
        val served = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val n = served.incrementAndGet()
                if (n == 1) gate.await(3, TimeUnit.SECONDS)
                return MockResponse().setBody(pageJson("row-$n", "body-$n"))
            }
        }

        var now = 2_000_000L
        val api = HapiApi(baseUrl = server.url("/"), client = client, clockMs = { now })
        val query = MessagesQuery.Latest(limit = INITIAL_PAGE_SIZE)

        val bgJob = launch(start = CoroutineStart.UNDISPATCHED) { api.warmMessages("s1", query, "v1") }
        // Wait until MockWebServer has accepted request #1
        while (served.get() < 1) Thread.sleep(5)

        // Tap promotes in-flight warm; cancelling background job & reconciling empty versions must NOT abort it!
        api.prefetchMessages("s1", query)
        bgJob.cancel()
        api.reconcileWarmMessages(emptyMap())

        val open = async(start = CoroutineStart.UNDISPATCHED) { api.getMessages("s1", query) }
        gate.countDown()
        assertEquals("row-1", open.await().messages.single().id)
        assertEquals(1, served.get())

        // Promoting just before 30s expiry does NOT extend original deadline
        assertNotNull(api.warmMessages("s2", query, "v1"))
        now += HapiApi.WARM_PAGE_TTL_MS - 1L
        api.prefetchMessages("s2", query)
        now += 2L
        assertEquals("row-3", api.getMessages("s2", query).messages.single().id)
    }

    @Test
    fun `oversized warm response and stale stillRelevant are discarded and retried once on foreground`() = runBlocking {
        val huge = pageJson("huge", "x".repeat(600_000)) // 1.2 MiB UTF-16 > 1 MiB budget
        server.enqueue(MockResponse().setBody(huge))
        server.enqueue(MockResponse().setBody(pageJson("normal-1", "ok")))
        server.enqueue(MockResponse().setBody(pageJson("stale-warm", "old")))
        server.enqueue(MockResponse().setBody(pageJson("fresh-2", "new")))

        val api = HapiApi(baseUrl = server.url("/"), client = client)
        val query = MessagesQuery.Latest(limit = INITIAL_PAGE_SIZE)

        // Oversized warm payload rejected -> returns null, foreground fetches fresh
        assertNull(api.warmMessages("s-big", query, "v1"))
        api.prefetchMessages("s-big", query)
        assertEquals("normal-1", api.getMessages("s-big", query).messages.single().id)
        assertEquals(2, server.requestCount)

        // stillRelevant turns false before delivery -> discarded & retried once on foreground
        var relevant = true
        assertNotNull(api.warmMessages("s-stale", query, "v1", stillRelevant = { relevant }))
        api.prefetchMessages("s-stale", query)
        relevant = false
        assertEquals("fresh-2", api.getMessages("s-stale", query).messages.single().id)
        assertEquals(4, server.requestCount)
    }

    @Test
    fun `stalled promoted warm before headers times out adaptively and retries once with normal priority`() = runBlocking {
        val stallFirst = CountDownLatch(1)
        val count = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val n = count.incrementAndGet()
                if (n == 1) {
                    stallFirst.await(5, TimeUnit.SECONDS)
                }
                return MockResponse().setBody(pageJson("retry-$n", "ok"))
            }
        }
        val api = HapiApi(baseUrl = server.url("/"), client = client)
        val query = MessagesQuery.Latest(limit = INITIAL_PAGE_SIZE)

        val warmJob = launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                api.warmMessages("s-stall", query, "v1")
            } catch (_: CancellationException) {
            }
        }
        while (count.get() < 1) Thread.sleep(5)

        api.prefetchMessages("s-stall", query)
        // Adaptive floor is 350ms -> getMessages waits 350ms for stalled warm headers, cancels it, and retries once!
        val result = api.getMessages("s-stall", query)
        assertEquals("retry-2", result.messages.single().id)
        assertEquals(2, count.get())
        stallFirst.countDown()
        warmJob.cancel()
    }
}
