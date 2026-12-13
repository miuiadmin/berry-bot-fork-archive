package app.hapi.data.sse

import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Pure-JVM unit tests for [AndroidNetworkMonitor] safety defenses:
 * null ConnectivityManager, register/unregister exceptions, and idempotent close().
 */
class AndroidNetworkMonitorSafetyTest {

    @Test
    fun `null connectivity registrar publishes empty route and closes cleanly`() {
        val routes = mutableListOf<NetworkRoute>()
        val monitor = AndroidNetworkMonitor(registrar = null, onRoute = routes::add)

        assertFalse(monitor.isRegistered)
        assertEquals(1, routes.size)
        assertNull(routes.single().networkId)

        // Idempotent close on null registrar must never throw.
        monitor.close()
        monitor.close()
        assertFalse(monitor.isRegistered)
    }

    @Test
    fun `register failure leaves monitor unregistered and close skips unregister`() {
        val routes = mutableListOf<NetworkRoute>()
        val unregisterCalls = AtomicInteger(0)
        val registrar = object : NetworkMonitorRegistrar {
            override fun readInitialRoute(): NetworkRoute = NetworkRoute(networkId = 42L, interfaceName = "wlan0")
            override fun register(onRoute: (NetworkRoute) -> Unit) {
                throw SecurityException("OEM denied registerDefaultNetworkCallback")
            }

            override fun unregister() {
                unregisterCalls.incrementAndGet()
            }
        }

        val monitor = AndroidNetworkMonitor(registrar = registrar, onRoute = routes::add)

        assertFalse(monitor.isRegistered)
        assertEquals(listOf(NetworkRoute(networkId = 42L, interfaceName = "wlan0")), routes)

        monitor.close()
        monitor.close()
        assertEquals(0, unregisterCalls.get(), "unregister must not run when register never succeeded")
    }

    @Test
    fun `close is idempotent and suppresses callbacks delivered after close`() {
        val routes = mutableListOf<NetworkRoute>()
        val unregisterCalls = AtomicInteger(0)
        var listener: ((NetworkRoute) -> Unit)? = null

        val registrar = object : NetworkMonitorRegistrar {
            override fun readInitialRoute(): NetworkRoute = NetworkRoute(networkId = 1L, interfaceName = "wlan0")
            override fun register(onRoute: (NetworkRoute) -> Unit) {
                listener = onRoute
            }

            override fun unregister() {
                unregisterCalls.incrementAndGet()
            }
        }

        val monitor = AndroidNetworkMonitor(registrar = registrar, onRoute = routes::add)
        assertTrue(monitor.isRegistered)

        val cellular = NetworkRoute(networkId = 2L, interfaceName = "rmnet0")
        listener?.invoke(cellular)
        assertEquals(2, routes.size)
        assertEquals(cellular, routes.last())

        monitor.close()
        assertFalse(monitor.isRegistered)
        assertEquals(1, unregisterCalls.get())

        // Second and third close() calls must be no-ops.
        monitor.close()
        monitor.close()
        assertEquals(1, unregisterCalls.get())

        // Late callback after close must be ignored.
        listener?.invoke(NetworkRoute(networkId = 3L, interfaceName = "wlan1"))
        assertEquals(2, routes.size)
    }

    @Test
    fun `initial read failure and unregister failure are absorbed safely`() {
        val routes = mutableListOf<NetworkRoute>()
        val unregisterCalls = AtomicInteger(0)

        val registrar = object : NetworkMonitorRegistrar {
            override fun readInitialRoute(): NetworkRoute {
                throw SecurityException("activeNetwork blocked")
            }

            override fun register(onRoute: (NetworkRoute) -> Unit) = Unit

            override fun unregister() {
                unregisterCalls.incrementAndGet()
                throw IllegalArgumentException("NetworkCallback was not registered")
            }
        }

        val monitor = AndroidNetworkMonitor(registrar = registrar, onRoute = routes::add)
        assertTrue(monitor.isRegistered)
        assertEquals(1, routes.size)
        assertNull(routes.single().networkId)

        // unregister throwing must not escape close(); repeated close() stays idempotent.
        monitor.close()
        monitor.close()
        assertFalse(monitor.isRegistered)
        assertEquals(1, unregisterCalls.get())
    }
}
