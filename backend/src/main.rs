use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};

use giapha_backend::config::Config;

/// Dual-stack listener on `[::]:port` (what Node's `listen(port)` binds); IPv4-only hosts get `0.0.0.0`.
fn bind(port: u16) -> std::io::Result<tokio::net::TcpListener> {
    use socket2::{Domain, Protocol, Socket, Type};
    let v6 = Socket::new(Domain::IPV6, Type::STREAM, Some(Protocol::TCP)).and_then(|s| {
        s.set_only_v6(false)?;
        Ok((s, SocketAddr::from((Ipv6Addr::UNSPECIFIED, port))))
    });
    let (socket, addr) = match v6 {
        Ok(pair) => pair,
        Err(_) => (Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))?, SocketAddr::from((Ipv4Addr::UNSPECIFIED, port))),
    };
    #[cfg(unix)]
    socket.set_reuse_address(true)?;
    socket.bind(&addr.into())?;
    socket.listen(1024)?;
    socket.set_nonblocking(true)?;
    tokio::net::TcpListener::from_std(socket.into())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = ctrl_c => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    ctrl_c.await;
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if !args.is_empty() {
        let _ = dotenvy::dotenv();
        if let Some(code) = giapha_backend::cli::run(&args).await {
            std::process::exit(code);
        }
    }
    let cfg = match Config::from_env() {
        Ok(cfg) => cfg,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    let port = cfg.port;
    let st = match giapha_backend::build_state(cfg) {
        Ok(st) => st,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    let listener = match bind(port) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("cannot listen on port {port}: {e}");
            std::process::exit(1);
        }
    };
    tracing::info!("listening on port {port}");
    if let Err(e) = giapha_backend::serve(listener, st, shutdown_signal()).await {
        eprintln!("server error: {e}");
        std::process::exit(1);
    }
}
