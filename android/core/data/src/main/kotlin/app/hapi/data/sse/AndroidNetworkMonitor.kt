package app.hapi.data.sse

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import java.io.Closeable
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Abstraction over [ConnectivityManager] registration so nullability,
 * registration-state tracking, exception guards, and idempotent [Closeable.close]
 * can be verified cleanly on the plain JVM without stubbed framework classes.
 */
internal interface NetworkMonitorRegistrar {
    fun readInitialRoute(): NetworkRoute
    fun register(onRoute: (NetworkRoute) -> Unit)
    fun unregister()
}

/** One monitor per active hub; no internet-validation or metering gate. */
class AndroidNetworkMonitor internal constructor(
    private val registrar: NetworkMonitorRegistrar?,
    private val onRoute: (NetworkRoute) -> Unit,
) : Closeable {

    constructor(
        context: Context,
        onRoute: (NetworkRoute) -> Unit,
    ) : this(
        registrar = resolveRegistrar(context),
        onRoute = onRoute,
    )

    private val registered = AtomicBoolean(false)
    private val closed = AtomicBoolean(false)

    internal val isRegistered: Boolean get() = registered.get()

    init {
        val activeRegistrar = registrar
        if (activeRegistrar == null) {
            onRoute(EMPTY_ROUTE)
        } else {
            val initialRoute = runCatching { activeRegistrar.readInitialRoute() }.getOrDefault(EMPTY_ROUTE)
            onRoute(initialRoute)
            val registeredOk = runCatching {
                activeRegistrar.register { route ->
                    if (!closed.get()) onRoute(route)
                }
            }.isSuccess
            if (registeredOk) {
                if (closed.get()) {
                    runCatching { activeRegistrar.unregister() }
                } else {
                    registered.set(true)
                }
            }
        }
    }

    override fun close() {
        closed.set(true)
        if (!registered.compareAndSet(true, false)) return
        val activeRegistrar = registrar ?: return
        runCatching { activeRegistrar.unregister() }
    }

    private companion object {
        val EMPTY_ROUTE = NetworkRoute(
            networkId = null,
            interfaceName = null,
            routes = emptySet(),
            addresses = emptySet(),
        )
    }
}

private class ConnectivityManagerRegistrar(
    private val manager: ConnectivityManager,
) : NetworkMonitorRegistrar {

    @Volatile
    private var current: Network? = null

    private var callback: ConnectivityManager.NetworkCallback? = null

    private fun toRoute(
        network: Network?,
        properties: LinkProperties? = network?.let { runCatching { manager.getLinkProperties(it) }.getOrNull() },
    ): NetworkRoute = NetworkRoute(
        networkId = network?.networkHandle,
        interfaceName = properties?.interfaceName,
        routes = properties?.routes?.map { it.toString() }?.toSet().orEmpty(),
        addresses = properties?.linkAddresses?.map { it.toString() }?.toSet().orEmpty(),
    )

    override fun readInitialRoute(): NetworkRoute {
        val initial = runCatching { manager.activeNetwork }.getOrNull()
        current = initial
        return toRoute(initial)
    }

    override fun register(onRoute: (NetworkRoute) -> Unit) {
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                current = network
                // API 26+ delivers link properties immediately after availability.
                // Wait for that snapshot: querying here can race, publishing a
                // partial route and reconnecting twice for a single network change.
            }

            override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
                if (network == current) onRoute(toRoute(network, properties))
            }

            override fun onLost(network: Network) {
                if (network == current) {
                    current = null
                    onRoute(toRoute(null, null))
                }
            }
        }
        callback = cb
        manager.registerDefaultNetworkCallback(cb)
    }

    override fun unregister() {
        val cb = callback ?: return
        callback = null
        manager.unregisterNetworkCallback(cb)
    }
}

private fun resolveRegistrar(context: Context): NetworkMonitorRegistrar? =
    runCatching { context.getSystemService(ConnectivityManager::class.java) }
        .getOrNull()
        ?.let(::ConnectivityManagerRegistrar)
