use std::env;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::str::FromStr as _;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use http::{
    HeaderMap, HeaderValue, Method, Request as HttpRequest, Response as HttpResponse, StatusCode,
    header,
};
use http_body_util::{BodyExt as _, Limited};
use kankal_grpc::auth::{AuthConfig, Authenticator};
use kankal_grpc::proto::items_service_server::ItemsServiceServer;
use kankal_grpc::workspace::{CookieSecurity, IpNet, Workspace, prune_expired_sessions};
use kankal_grpc::workspace_proto::workspace_service_server::{
    WorkspaceService as _, WorkspaceServiceServer,
};
use kankal_grpc::workspace_proto::{
    CreateItemRequest, DeleteItemRequest, GetSessionRequest, ListItemsRequest, SignInRequest,
    SignOutRequest, UpdateItemRequest,
};
use kankal_grpc::{ItemHandler, item_service};
use serde::Serialize;
use serde::de::DeserializeOwned;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tokio::sync::Mutex;
use tonic::body::Body as TonicBody;
use tonic::metadata::{MetadataKey, MetadataValue};
use tonic::transport::server::TcpConnectInfo;
use tonic::transport::{Identity, Server, ServerTlsConfig};
use tonic::{Code, Request as TonicRequest, Status};
use tonic_health::ServingStatus;
use tonic_health::server::HealthReporter;
use tower::{Layer, Service};

mod observability;

const DESCRIPTOR: &[u8] = tonic::include_file_descriptor_set!("kankal_descriptor");
const MAX_JSON_BODY: usize = 16 * 1024;
const READINESS_TTL: Duration = Duration::from_secs(5);

struct Config {
    address: SocketAddr,
    auth: Option<AuthConfig>,
    database_url: Option<String>,
    secure_cookie: bool,
    trust_proxy_tls: bool,
    trusted_proxies: Vec<IpNet>,
    enable_reflection: bool,
    tls_identity: Option<Identity>,
}

impl Config {
    fn from_env() -> Result<Self, &'static str> {
        let address = env::var("KANKAL_ADDR")
            .unwrap_or_else(|_| "127.0.0.1:50051".to_owned())
            .parse::<SocketAddr>()
            .map_err(|_| "invalid KANKAL_ADDR")?;
        let database_url = env::var("KANKAL_DATABASE_URL").ok();
        let identity_settings = [
            "KANKAL_OIDC_ISSUER",
            "KANKAL_OIDC_AUDIENCE",
            "KANKAL_OIDC_JWKS_URL",
            "KANKAL_ALLOWED_SUBJECTS",
        ];
        let auth = if database_url.is_some()
            && identity_settings
                .iter()
                .all(|key| env::var_os(key).is_none())
        {
            None
        } else {
            let issuer =
                env::var("KANKAL_OIDC_ISSUER").map_err(|_| "KANKAL_OIDC_ISSUER is required")?;
            let audience =
                env::var("KANKAL_OIDC_AUDIENCE").map_err(|_| "KANKAL_OIDC_AUDIENCE is required")?;
            let jwks_url =
                env::var("KANKAL_OIDC_JWKS_URL").map_err(|_| "KANKAL_OIDC_JWKS_URL is required")?;
            let subjects = env::var("KANKAL_ALLOWED_SUBJECTS")
                .map_err(|_| "KANKAL_ALLOWED_SUBJECTS is required")?;
            Some(AuthConfig::new(
                &issuer,
                &audience,
                &jwks_url,
                subjects.split(','),
            )?)
        };

        let tls_identity = match (
            env::var("KANKAL_TLS_CERT_PATH"),
            env::var("KANKAL_TLS_KEY_PATH"),
        ) {
            (Ok(cert_path), Ok(key_path)) => {
                let cert = std::fs::read(cert_path).map_err(|_| "cannot read TLS certificate")?;
                let key = std::fs::read(key_path).map_err(|_| "cannot read TLS private key")?;
                Some(Identity::from_pem(cert, key))
            }
            (Err(_), Err(_)) => None,
            _ => return Err("both TLS certificate and key paths are required"),
        };

        let trust_proxy_tls = match env::var("KANKAL_TRUST_PROXY_TLS").as_deref() {
            Ok("true") => true,
            Ok("false") | Err(env::VarError::NotPresent) => false,
            _ => return Err("invalid KANKAL_TRUST_PROXY_TLS"),
        };

        let allow_insecure_http = match env::var("KANKAL_ALLOW_INSECURE_HTTP").as_deref() {
            Ok("true") => true,
            Ok("false") | Err(env::VarError::NotPresent) => false,
            _ => return Err("invalid KANKAL_ALLOW_INSECURE_HTTP"),
        };

        if !address.ip().is_loopback()
            && tls_identity.is_none()
            && !trust_proxy_tls
            && !allow_insecure_http
        {
            return Err("TLS is required outside loopback");
        }

        let trusted_proxies = match env::var("KANKAL_TRUSTED_PROXIES") {
            Ok(raw) => raw
                .split(',')
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .map(|item| {
                    item.parse::<IpNet>()
                        .map_err(|_| "invalid KANKAL_TRUSTED_PROXIES")
                })
                .collect::<Result<Vec<_>, _>>()?,
            Err(env::VarError::NotPresent) if trust_proxy_tls => {
                vec![
                    IpNet::from_ip(IpAddr::from([127, 0, 0, 1])),
                    IpNet::from_ip(IpAddr::from([0, 0, 0, 0, 0, 0, 0, 1])),
                ]
            }
            Err(env::VarError::NotPresent) => Vec::new(),
            Err(_) => return Err("invalid KANKAL_TRUSTED_PROXIES"),
        };

        let secure_cookie = match env::var("KANKAL_SECURE_COOKIES").as_deref() {
            Ok("true") => true,
            Ok("false")
                if (address.ip().is_loopback() || allow_insecure_http)
                    && tls_identity.is_none()
                    && !trust_proxy_tls =>
            {
                false
            }
            Ok(_) => return Err("invalid KANKAL_SECURE_COOKIES"),
            Err(env::VarError::NotPresent) => {
                (!address.ip().is_loopback() && !allow_insecure_http)
                    || tls_identity.is_some()
                    || trust_proxy_tls
            }
            Err(_) => return Err("invalid KANKAL_SECURE_COOKIES"),
        };

        let enable_reflection = match env::var("KANKAL_ENABLE_REFLECTION").as_deref() {
            Ok("true") => true,
            Ok("false") => false,
            Err(env::VarError::NotPresent) => address.ip().is_loopback(),
            _ => return Err("invalid KANKAL_ENABLE_REFLECTION"),
        };

        Ok(Self {
            address,
            auth,
            database_url,
            secure_cookie,
            trust_proxy_tls,
            trusted_proxies,
            enable_reflection,
            tls_identity,
        })
    }
}

#[derive(Clone)]
struct ReadinessProbe {
    auth: Option<Authenticator>,
    pool: Option<sqlx::PgPool>,
    reporter: HealthReporter,
    cached: Arc<Mutex<Option<(Instant, bool)>>>,
    draining: Arc<AtomicBool>,
}

impl ReadinessProbe {
    async fn check(&self) -> bool {
        if self.draining.load(Ordering::Acquire) {
            return false;
        }
        let mut guard = self.cached.lock().await;
        if self.draining.load(Ordering::Acquire) {
            *guard = Some((Instant::now(), false));
            return false;
        }
        if let Some((checked_at, ready)) = *guard
            && checked_at.elapsed() < READINESS_TTL
        {
            return ready;
        }
        let auth_ready = match &self.auth {
            Some(auth) => auth.ready().await,
            None => true,
        };
        let db_ready = match &self.pool {
            Some(pool) => matches!(
                tokio::time::timeout(
                    Duration::from_secs(1),
                    sqlx::query("SELECT 1").persistent(false).execute(pool)
                )
                .await,
                Ok(Ok(_))
            ),
            None => true,
        };
        if self.draining.load(Ordering::Acquire) {
            *guard = Some((Instant::now(), false));
            return false;
        }
        let status = |ok| {
            if ok {
                ServingStatus::Serving
            } else {
                ServingStatus::NotServing
            }
        };
        if self.auth.is_some() {
            self.reporter
                .set_service_status("kankal.items.v1.ItemsService", status(auth_ready))
                .await;
        }
        if self.pool.is_some() {
            self.reporter
                .set_service_status("kankal.workspace.v1.WorkspaceService", status(db_ready))
                .await;
        }
        let ready = auth_ready && db_ready;
        self.reporter.set_service_status("", status(ready)).await;
        *guard = Some((Instant::now(), ready));
        ready
    }
}

#[derive(Clone)]
struct HttpGatewayLayer {
    readiness: ReadinessProbe,
    workspace: Option<Workspace>,
    trust_proxy_tls: bool,
    trusted_proxies: Arc<[IpNet]>,
}

impl<S> Layer<S> for HttpGatewayLayer {
    type Service = HttpGatewayService<S>;

    fn layer(&self, inner: S) -> Self::Service {
        HttpGatewayService {
            inner,
            readiness: self.readiness.clone(),
            workspace: self.workspace.clone(),
            trust_proxy_tls: self.trust_proxy_tls,
            trusted_proxies: self.trusted_proxies.clone(),
        }
    }
}

#[derive(Clone)]
struct HttpGatewayService<S> {
    inner: S,
    readiness: ReadinessProbe,
    workspace: Option<Workspace>,
    trust_proxy_tls: bool,
    trusted_proxies: Arc<[IpNet]>,
}

fn json_response(
    status: StatusCode,
    body: String,
    set_cookie: Option<HeaderValue>,
) -> HttpResponse<TonicBody> {
    let mut response = HttpResponse::new(TonicBody::new(http_body_util::Full::new(
        bytes::Bytes::from(body),
    )));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if let Some(cookie) = set_cookie {
        response.headers_mut().insert(header::SET_COOKIE, cookie);
    }
    response
}

fn connect_error_response(err: Status) -> HttpResponse<TonicBody> {
    let (http_status, connect_code) = match err.code() {
        Code::InvalidArgument => (StatusCode::BAD_REQUEST, "invalid_argument"),
        Code::OutOfRange => (StatusCode::BAD_REQUEST, "out_of_range"),
        Code::Unauthenticated => (StatusCode::UNAUTHORIZED, "unauthenticated"),
        Code::PermissionDenied => (StatusCode::FORBIDDEN, "permission_denied"),
        Code::NotFound => (StatusCode::NOT_FOUND, "not_found"),
        Code::AlreadyExists => (StatusCode::CONFLICT, "already_exists"),
        Code::Aborted => (StatusCode::CONFLICT, "aborted"),
        Code::ResourceExhausted => (StatusCode::TOO_MANY_REQUESTS, "resource_exhausted"),
        Code::FailedPrecondition => (StatusCode::BAD_REQUEST, "failed_precondition"),
        Code::Unimplemented => (StatusCode::NOT_FOUND, "unimplemented"),
        Code::DeadlineExceeded => (StatusCode::GATEWAY_TIMEOUT, "deadline_exceeded"),
        Code::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
        _ => (StatusCode::INTERNAL_SERVER_ERROR, "internal"),
    };
    let payload = serde_json::json!({
        "code": connect_code,
        "message": err.message(),
    })
    .to_string();
    json_response(http_status, payload, None)
}

fn is_connect_unary_json(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| {
            let media_type = ct.split(';').next().unwrap_or("").trim();
            media_type.eq_ignore_ascii_case("application/json")
        })
}

fn is_connect_streaming_json(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| {
            let media_type = ct.split(';').next().unwrap_or("").trim();
            media_type.eq_ignore_ascii_case("application/connect+json")
        })
}

fn build_tonic_request<T>(
    payload: T,
    headers: &HeaderMap,
    peer: Option<TcpConnectInfo>,
) -> Result<TonicRequest<T>, Status> {
    let mut req = TonicRequest::new(payload);
    if let Some(info) = peer {
        req.extensions_mut().insert(info);
    }
    if let Some(auth_val) = headers.get(header::AUTHORIZATION) {
        let auth_str = auth_val
            .to_str()
            .map_err(|_| Status::unauthenticated("invalid authorization header"))?;
        let meta_val = MetadataValue::try_from(auth_str)
            .map_err(|_| Status::unauthenticated("invalid authorization header"))?;
        req.metadata_mut().insert("authorization", meta_val);
    }
    for name in ["origin", "sec-fetch-site"] {
        if let Some(val) = headers.get(name) {
            let val_str = val
                .to_str()
                .map_err(|_| Status::invalid_argument("malformed security header"))?;
            let meta_key = MetadataKey::from_bytes(name.as_bytes())
                .map_err(|_| Status::invalid_argument("malformed security header"))?;
            let meta_val = MetadataValue::try_from(val_str)
                .map_err(|_| Status::invalid_argument("malformed security header"))?;
            req.metadata_mut().insert(meta_key, meta_val);
        }
    }
    for name in ["cookie", "x-forwarded-for", "traceparent", "tracestate"] {
        if let Some(val) = headers.get(name)
            && let Ok(val_str) = val.to_str()
            && let (Ok(meta_key), Ok(meta_val)) = (
                MetadataKey::from_bytes(name.as_bytes()),
                MetadataValue::try_from(val_str),
            )
        {
            req.metadata_mut().insert(meta_key, meta_val);
        }
    }
    Ok(req)
}

async fn call_json_rpc<Req, Res, F, Fut>(
    body_bytes: &[u8],
    headers: &HeaderMap,
    peer: Option<TcpConnectInfo>,
    handler: F,
) -> HttpResponse<TonicBody>
where
    Req: DeserializeOwned,
    Res: Serialize,
    F: FnOnce(TonicRequest<Req>) -> Fut,
    Fut: Future<Output = Result<tonic::Response<Res>, Status>>,
{
    let slice = if body_bytes.is_empty() {
        b"{}"
    } else {
        body_bytes
    };
    let parsed: Req = match serde_json::from_slice(slice) {
        Ok(val) => val,
        Err(_) => {
            return connect_error_response(Status::invalid_argument("invalid JSON request body"));
        }
    };
    let req = match build_tonic_request(parsed, headers, peer) {
        Ok(val) => val,
        Err(status) => return connect_error_response(status),
    };
    match handler(req).await {
        Ok(res) => {
            let set_cookie = res
                .metadata()
                .get("set-cookie")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| HeaderValue::from_str(s).ok());
            match serde_json::to_string(res.get_ref()) {
                Ok(json) => json_response(StatusCode::OK, json, set_cookie),
                Err(_) => connect_error_response(Status::internal("serialization failed")),
            }
        }
        Err(status) => connect_error_response(status),
    }
}

async fn dispatch_connect_json(
    workspace: Workspace,
    method_name: &str,
    req: HttpRequest<TonicBody>,
) -> HttpResponse<TonicBody> {
    let peer = req.extensions().get::<TcpConnectInfo>().cloned();
    let headers = req.headers().clone();
    let collected = match Limited::new(req.into_body(), MAX_JSON_BODY).collect().await {
        Ok(buf) => buf.to_bytes(),
        Err(_) => {
            return connect_error_response(Status::out_of_range("request body exceeds 16 KiB"));
        }
    };
    match method_name {
        "SignIn" => {
            call_json_rpc(
                &collected,
                &headers,
                peer,
                |r: TonicRequest<SignInRequest>| async move { workspace.sign_in(r).await },
            )
            .await
        }
        "GetSession" => {
            call_json_rpc(
                &collected,
                &headers,
                peer,
                |r: TonicRequest<GetSessionRequest>| async move { workspace.get_session(r).await },
            )
            .await
        }
        "SignOut" => {
            call_json_rpc(
                &collected,
                &headers,
                peer,
                |r: TonicRequest<SignOutRequest>| async move { workspace.sign_out(r).await },
            )
            .await
        }
        "ListItems" => {
            call_json_rpc(
                &collected,
                &headers,
                peer,
                |r: TonicRequest<ListItemsRequest>| async move { workspace.list_items(r).await },
            )
            .await
        }
        "CreateItem" => {
            call_json_rpc(
                &collected,
                &headers,
                peer,
                |r: TonicRequest<CreateItemRequest>| async move { workspace.create_item(r).await },
            )
            .await
        }
        "UpdateItem" => {
            call_json_rpc(
                &collected,
                &headers,
                peer,
                |r: TonicRequest<UpdateItemRequest>| async move { workspace.update_item(r).await },
            )
            .await
        }
        "DeleteItem" => {
            call_json_rpc(
                &collected,
                &headers,
                peer,
                |r: TonicRequest<DeleteItemRequest>| async move { workspace.delete_item(r).await },
            )
            .await
        }
        _ => connect_error_response(Status::unimplemented("unknown workspace method")),
    }
}

impl<S> Service<HttpRequest<TonicBody>> for HttpGatewayService<S>
where
    S: Service<HttpRequest<TonicBody>, Response = HttpResponse<TonicBody>> + Clone + Send + 'static,
    S::Future: Send + 'static,
    S::Error: Send + 'static,
{
    type Response = HttpResponse<TonicBody>;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: HttpRequest<TonicBody>) -> Self::Future {
        let path = req.uri().path();
        if req.method() == Method::GET && path == "/live" {
            return Box::pin(async {
                Ok(json_response(
                    StatusCode::OK,
                    "{\"status\":\"ok\"}".to_owned(),
                    None,
                ))
            });
        }
        if req.method() == Method::GET && path == "/ready" {
            let readiness = self.readiness.clone();
            return Box::pin(async move {
                if readiness.check().await {
                    Ok(json_response(
                        StatusCode::OK,
                        "{\"status\":\"ready\"}".to_owned(),
                        None,
                    ))
                } else {
                    Ok(json_response(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "{\"status\":\"not_ready\"}".to_owned(),
                        None,
                    ))
                }
            });
        }

        if self.trust_proxy_tls {
            let peer_trusted = req
                .extensions()
                .get::<TcpConnectInfo>()
                .and_then(|info| info.remote_addr())
                .is_some_and(|addr| {
                    self.trusted_proxies
                        .iter()
                        .any(|net| net.contains(addr.ip()))
                });
            let forwarded_https = req
                .headers()
                .get("x-forwarded-proto")
                .and_then(|v| v.to_str().ok())
                .and_then(|raw| raw.split(',').next())
                .is_some_and(|proto| proto.trim().eq_ignore_ascii_case("https"));
            if !peer_trusted || !forwarded_https {
                return Box::pin(async {
                    Ok(json_response(
                        StatusCode::FORBIDDEN,
                        "{\"code\":\"permission_denied\",\"message\":\"HTTPS required\"}"
                            .to_owned(),
                        None,
                    ))
                });
            }
        }

        if req.method() == Method::POST
            && let Some(method_name) = path.strip_prefix("/kankal.workspace.v1.WorkspaceService/")
            && !method_name.contains('/')
            && let Some(workspace) = self.workspace.clone()
        {
            if is_connect_streaming_json(req.headers()) {
                return Box::pin(async {
                    Ok(json_response(
                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                        "{\"code\":\"unimplemented\",\"message\":\"framed connect streaming is not supported; use unary application/json\"}"
                            .to_owned(),
                        None,
                    ))
                });
            }
            if is_connect_unary_json(req.headers()) {
                let method = method_name.to_owned();
                return Box::pin(async move {
                    Ok(dispatch_connect_json(workspace, &method, req).await)
                });
            }
        }

        if path.starts_with("/grpc.health.v1.Health/") {
            let readiness = self.readiness.clone();
            let mut inner = self.inner.clone();
            return Box::pin(async move {
                let _ = readiness.check().await;
                std::future::poll_fn(|cx| inner.poll_ready(cx)).await?;
                inner.call(req).await
            });
        }

        let fut = self.inner.call(req);
        Box::pin(fut)
    }
}

#[tokio::main]
async fn main() {
    let telemetry = match observability::init() {
        Ok(telemetry) => telemetry,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(1);
        }
    };
    let result = run().await;
    if let Err(message) = result {
        tracing::error!(outcome = message);
    }
    telemetry.shutdown();
    if result.is_err() {
        std::process::exit(1);
    }
}

fn is_transaction_pooler(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.contains("pgbouncer=true")
        || lower.contains("-pooler")
        || lower.contains("pool_mode=transaction")
}

async fn connect_pool(url: &str) -> Result<sqlx::PgPool, &'static str> {
    let mut opts = PgConnectOptions::from_str(url).map_err(|_| "invalid database URL")?;
    if is_transaction_pooler(url) {
        opts = opts.statement_cache_capacity(0);
    }
    PgPoolOptions::new()
        .min_connections(0)
        .max_connections(10)
        .idle_timeout(Duration::from_secs(60))
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(opts)
        .await
        .map_err(|_| "database connection failed")
}

async fn run() -> Result<(), &'static str> {
    let config = Config::from_env()?;
    let auth = match config.auth {
        Some(auth) => {
            let auth = Authenticator::new(auth)?;
            auth.refresh()
                .await
                .map_err(|_| "cannot load identity keys")?;
            Some(auth)
        }
        None => None,
    };
    let items = auth.clone().map(item_service);
    let persistent_statements = config
        .database_url
        .as_deref()
        .is_none_or(|url| !is_transaction_pooler(url));
    let workspace_pool = if let Some(url) = &config.database_url {
        let pool = connect_pool(url).await?;
        sqlx::migrate!()
            .run(&pool)
            .await
            .map_err(|_| "database migration failed")?;
        let _ = prune_expired_sessions(&pool).await;
        Some(pool)
    } else {
        None
    };

    let workspace_handler = workspace_pool.clone().map(|pool| {
        Workspace::with_trusted_proxies(
            pool,
            if config.secure_cookie {
                CookieSecurity::Secure
            } else {
                CookieSecurity::LocalHttp
            },
            config.trusted_proxies.clone(),
        )
        .with_persistent_statements(persistent_statements)
    });
    let workspace_service = workspace_handler
        .clone()
        .map(|ws| WorkspaceServiceServer::new(ws).max_decoding_message_size(16 * 1024));

    let (reporter, health) = tonic_health::server::health_reporter();
    if items.is_some() {
        reporter
            .set_serving::<ItemsServiceServer<ItemHandler>>()
            .await;
    }
    if workspace_service.is_some() {
        reporter
            .set_serving::<WorkspaceServiceServer<Workspace>>()
            .await;
    }
    reporter
        .set_service_status("", ServingStatus::Serving)
        .await;

    let draining = Arc::new(AtomicBool::new(false));
    let readiness = ReadinessProbe {
        auth: auth.clone(),
        pool: workspace_pool.clone(),
        reporter: reporter.clone(),
        cached: Arc::new(Mutex::new(None)),
        draining: draining.clone(),
    };

    let refresh_auth = auth.clone();
    let refresh_reporter = reporter.clone();
    let refresh_draining = draining.clone();
    let prune_workspace = workspace_handler.clone();
    let prune_pool = workspace_pool.clone();
    let refresh_task = tokio::spawn(async move {
        let mut interval = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_secs(60),
            Duration::from_secs(60),
        );
        let mut ticks: u64 = 0;
        loop {
            interval.tick().await;
            if refresh_draining.load(Ordering::Acquire) {
                break;
            }
            ticks = ticks.wrapping_add(1);
            if ticks.is_multiple_of(60)
                && let (Some(ws), Some(pool)) = (&prune_workspace, &prune_pool)
                && ws.take_session_created()
                && prune_expired_sessions(pool).await.is_err()
            {
                tracing::warn!(outcome = "workspace_session_prune_failed");
            }
            let Some(refresh_auth) = &refresh_auth else {
                continue;
            };
            let ok = refresh_auth.refresh().await.is_ok();
            if !ok {
                tracing::warn!(outcome = "identity_key_refresh_failed");
            }
            if refresh_draining.load(Ordering::Acquire) {
                break;
            }
            refresh_reporter
                .set_service_status(
                    "kankal.items.v1.ItemsService",
                    if ok {
                        ServingStatus::Serving
                    } else {
                        ServingStatus::NotServing
                    },
                )
                .await;
        }
    });

    let reflection = if config.enable_reflection {
        Some(
            tonic_reflection::server::Builder::configure()
                .register_encoded_file_descriptor_set(DESCRIPTOR)
                .build_v1()
                .map_err(|_| "cannot start gRPC reflection")?,
        )
    } else {
        None
    };

    let gateway = HttpGatewayLayer {
        readiness,
        workspace: workspace_handler,
        trust_proxy_tls: config.trust_proxy_tls,
        trusted_proxies: config.trusted_proxies.into(),
    };

    let mut server = Server::builder()
        .accept_http1(true)
        .layer(gateway)
        .layer(tonic_web::GrpcWebLayer::new())
        .timeout(Duration::from_secs(10))
        .concurrency_limit_per_connection(64);
    if let Some(identity) = config.tls_identity {
        server = server
            .tls_config(ServerTlsConfig::new().identity(identity))
            .map_err(|_| "invalid TLS configuration")?;
    }
    tracing::info!(outcome = "starting");
    let shutdown_draining = draining.clone();
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);
    let mut shutdown_task = tokio::spawn(async move {
        shutdown_signal().await;
        shutdown_draining.store(true, Ordering::Release);
        reporter
            .set_service_status("", ServingStatus::NotServing)
            .await;
        reporter
            .set_not_serving::<ItemsServiceServer<ItemHandler>>()
            .await;
        reporter
            .set_not_serving::<WorkspaceServiceServer<Workspace>>()
            .await;
        tracing::info!(outcome = "stopping");
        let _ = shutdown_tx.send(true);
    });
    let serve = server
        .add_service(health)
        .add_optional_service(reflection)
        .add_optional_service(items)
        .add_optional_service(workspace_service)
        .serve_with_shutdown(config.address, async move {
            let _ = shutdown_rx.changed().await;
        });
    tokio::pin!(serve);
    let result = tokio::select! {
        result = &mut serve => result.map_err(|_| "gRPC server stopped unexpectedly"),
        _ = &mut shutdown_task => {
            tokio::time::timeout(Duration::from_secs(10), &mut serve)
                .await
                .map_err(|_| "graceful shutdown timed out")
                .and_then(|result| result.map_err(|_| "gRPC server stopped unexpectedly"))
        }
    };
    shutdown_task.abort();
    refresh_task.abort();
    result?;
    tracing::info!(outcome = "stopped");
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {},
                _ = terminate.recv() => {},
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
