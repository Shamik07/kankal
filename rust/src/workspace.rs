use std::collections::HashMap;
use std::net::IpAddr;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use rand::{RngCore, rngs::OsRng};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use tokio::sync::Semaphore;
use tonic::{Request, Response, Status};

use crate::workspace_proto::workspace_service_server::WorkspaceService;
use crate::workspace_proto::{
    CreateItemRequest, CreateItemResponse, DeleteItemRequest, DeleteItemResponse,
    GetSessionRequest, GetSessionResponse, Item, ListItemsRequest, ListItemsResponse, Session,
    SignInRequest, SignInResponse, SignOutRequest, SignOutResponse, UpdateItemRequest,
    UpdateItemResponse,
};
use crate::{RpcTelemetry, start_call};

const EMAIL_LIMIT: usize = 5;
const EMAIL_WINDOW: Duration = Duration::from_secs(900);
const IP_LIMIT: usize = 30;
const IP_WINDOW: Duration = Duration::from_secs(60);
const MAX_TRACKED_KEYS: usize = 10_000;

#[derive(Clone, Copy)]
pub enum CookieSecurity {
    Secure,
    LocalHttp,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IpNet {
    addr: IpAddr,
    prefix: u8,
}

impl IpNet {
    pub const fn from_ip(addr: IpAddr) -> Self {
        let prefix = match addr {
            IpAddr::V4(_) => 32,
            IpAddr::V6(_) => 128,
        };
        Self { addr, prefix }
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.addr, ip) {
            (IpAddr::V4(net), IpAddr::V4(candidate)) => {
                if self.prefix == 0 {
                    return true;
                }
                let mask = u32::MAX << (32 - u32::from(self.prefix));
                (u32::from(net) & mask) == (u32::from(candidate) & mask)
            }
            (IpAddr::V6(net), IpAddr::V6(candidate)) => {
                if self.prefix == 0 {
                    return true;
                }
                let mask = u128::MAX << (128 - u32::from(self.prefix));
                (u128::from(net) & mask) == (u128::from(candidate) & mask)
            }
            (IpAddr::V4(_), IpAddr::V6(candidate)) => candidate
                .to_ipv4_mapped()
                .is_some_and(|mapped| self.contains(IpAddr::V4(mapped))),
            (IpAddr::V6(_), IpAddr::V4(_)) => false,
        }
    }
}

impl FromStr for IpNet {
    type Err = &'static str;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        let trimmed = raw.trim();
        if let Some((addr_str, prefix_str)) = trimmed.split_once('/') {
            let addr = addr_str
                .parse::<IpAddr>()
                .map_err(|_| "invalid IP address")?;
            let prefix = prefix_str
                .parse::<u8>()
                .map_err(|_| "invalid CIDR prefix")?;
            let max_prefix = match addr {
                IpAddr::V4(_) => 32,
                IpAddr::V6(_) => 128,
            };
            if prefix > max_prefix {
                return Err("CIDR prefix out of range");
            }
            Ok(Self { addr, prefix })
        } else {
            let addr = trimmed
                .parse::<IpAddr>()
                .map_err(|_| "invalid IP address")?;
            Ok(Self::from_ip(addr))
        }
    }
}

#[derive(Clone)]
pub struct Workspace {
    pool: PgPool,
    secure_cookie: bool,
    persistent_statements: bool,
    trusted_proxies: Arc<[IpNet]>,
    attempts: Arc<Mutex<Attempts>>,
    hash_permits: Arc<Semaphore>,
    dummy_hash: Arc<str>,
    session_created: Arc<AtomicBool>,
    telemetry: RpcTelemetry,
}

#[derive(Default)]
struct Attempts {
    by_email: HashMap<String, Vec<Instant>>,
    by_ip: HashMap<String, Vec<Instant>>,
}

fn validate_and_normalize_account(email: &str, password: &str) -> Result<String, &'static str> {
    let normalized = email.trim().to_lowercase();
    if normalized.is_empty()
        || normalized.len() > 254
        || !normalized.contains('@')
        || password.len() < 12
        || password.len() > 1024
    {
        return Err("invalid account details");
    }
    Ok(normalized)
}

async fn hash_account_password(password: &str) -> Result<String, &'static str> {
    let owned = password.to_owned();
    tokio::task::spawn_blocking(move || {
        Argon2::default()
            .hash_password(owned.as_bytes(), &SaltString::generate(&mut OsRng))
            .map(|h| h.to_string())
    })
    .await
    .map_err(|_| "password hashing failed")?
    .map_err(|_| "password hashing failed")
}

pub async fn create_account(
    pool: &PgPool,
    email: &str,
    password: &str,
) -> Result<(), &'static str> {
    let email = validate_and_normalize_account(email, password)?;
    let hash = hash_account_password(password).await?;
    sqlx::query("INSERT INTO workspace_users (email, password_hash) VALUES ($1, $2)")
        .persistent(false)
        .bind(email)
        .bind(hash)
        .execute(pool)
        .await
        .map_err(|_| "account creation failed")?;
    Ok(())
}

pub async fn ensure_account(
    pool: &PgPool,
    email: &str,
    password: &str,
) -> Result<bool, &'static str> {
    let email = validate_and_normalize_account(email, password)?;
    let existing = sqlx::query_scalar::<_, i32>("SELECT 1 FROM workspace_users WHERE email = $1")
        .persistent(false)
        .bind(&email)
        .fetch_optional(pool)
        .await
        .map_err(|_| "account lookup failed")?;
    if existing.is_some() {
        return Ok(false);
    }
    let hash = hash_account_password(password).await?;
    let done = sqlx::query(
        "INSERT INTO workspace_users (email, password_hash) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING",
    )
    .persistent(false)
    .bind(email)
    .bind(hash)
    .execute(pool)
    .await
    .map_err(|_| "account creation failed")?;
    Ok(done.rows_affected() > 0)
}

pub async fn prune_expired_sessions(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let done = sqlx::query("DELETE FROM workspace_sessions WHERE expires_at <= now()")
        .persistent(false)
        .execute(pool)
        .await?;
    Ok(done.rows_affected())
}

fn evict_oldest_if_full(map: &mut HashMap<String, Vec<Instant>>, incoming: &str) {
    if map.len() < MAX_TRACKED_KEYS || map.contains_key(incoming) {
        return;
    }
    let oldest_key = map
        .iter()
        .filter_map(|(k, times)| times.last().copied().map(|last| (k.clone(), last)))
        .min_by_key(|(_, last)| *last)
        .map(|(k, _)| k);
    if let Some(key) = oldest_key {
        map.remove(&key);
    }
}

impl Workspace {
    pub fn new(pool: PgPool, cookie_security: CookieSecurity) -> Self {
        Self::with_trusted_proxies(pool, cookie_security, Vec::new())
    }

    pub fn with_trusted_proxies(
        pool: PgPool,
        cookie_security: CookieSecurity,
        trusted_proxies: Vec<IpNet>,
    ) -> Self {
        let dummy_hash = Argon2::default()
            .hash_password(b"invalid-password", &SaltString::generate(&mut OsRng))
            .expect("valid password hashing parameters")
            .to_string();
        let parallelism =
            std::thread::available_parallelism().map_or(2, |count| count.get().clamp(2, 4));
        Self {
            pool,
            secure_cookie: matches!(cookie_security, CookieSecurity::Secure),
            persistent_statements: true,
            trusted_proxies: trusted_proxies.into(),
            attempts: Arc::new(Mutex::new(Attempts::default())),
            hash_permits: Arc::new(Semaphore::new(parallelism)),
            dummy_hash: dummy_hash.into(),
            session_created: Arc::new(AtomicBool::new(false)),
            telemetry: RpcTelemetry::new(),
        }
    }

    pub fn with_persistent_statements(mut self, persistent: bool) -> Self {
        self.persistent_statements = persistent;
        self
    }

    pub fn take_session_created(&self) -> bool {
        self.session_created.swap(false, Ordering::AcqRel)
    }

    fn cookie_name(&self) -> &'static str {
        if self.secure_cookie {
            "__Host-kankal_session"
        } else {
            "kankal_session"
        }
    }

    fn cookie(&self, value: &str, max_age: u32) -> String {
        let name = self.cookie_name();
        format!(
            "{name}={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}{}",
            if self.secure_cookie { "; Secure" } else { "" }
        )
    }

    fn decode_hex_token(raw: &str) -> Option<Vec<u8>> {
        let bytes = hex::decode(raw.trim()).ok()?;
        if bytes.len() != 32 {
            return None;
        }
        Some(Sha256::digest(bytes).to_vec())
    }

    fn is_trusted_proxy(&self, ip: IpAddr) -> bool {
        self.trusted_proxies.iter().any(|net| net.contains(ip))
    }

    fn token<T>(&self, request: &Request<T>) -> Option<Vec<u8>> {
        if let Some(auth_val) = request.metadata().get("authorization") {
            let bearer = auth_val.to_str().ok()?.strip_prefix("Bearer ")?;
            return Self::decode_hex_token(bearer);
        }
        if let Some(fetch_site) = request.metadata().get("sec-fetch-site") {
            let site = fetch_site.to_str().ok()?.trim();
            if !site.eq_ignore_ascii_case("same-origin") && !site.eq_ignore_ascii_case("none") {
                return None;
            }
        }
        let cookie = request.metadata().get("cookie")?.to_str().ok()?;
        let expected_prefix = if self.secure_cookie {
            "__Host-kankal_session="
        } else {
            "kankal_session="
        };
        let raw = cookie
            .split(';')
            .map(str::trim)
            .find_map(|part| part.strip_prefix(expected_prefix))?;
        Self::decode_hex_token(raw)
    }

    fn client_ip<T>(&self, request: &Request<T>) -> String {
        let peer = request.remote_addr().map(|addr| addr.ip());
        if let Some(peer_ip) = peer
            && self.is_trusted_proxy(peer_ip)
            && let Some(xff) = request
                .metadata()
                .get("x-forwarded-for")
                .and_then(|v| v.to_str().ok())
        {
            for part in xff.rsplit(',') {
                if let Ok(ip) = part.trim().parse::<IpAddr>()
                    && !self.is_trusted_proxy(ip)
                {
                    return ip.to_string();
                }
            }
        }
        peer.map_or_else(|| "local".to_owned(), |ip| ip.to_string())
    }

    async fn user<T>(&self, request: &Request<T>) -> Result<(i64, String), Status> {
        let hash = self
            .token(request)
            .ok_or_else(|| Status::unauthenticated("sign in required"))?;
        sqlx::query_as::<_, (i64, String)>(
            "SELECT u.id, u.email FROM workspace_sessions s JOIN workspace_users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()",
        )
        .persistent(self.persistent_statements)
        .bind(hash)
        .fetch_optional(&self.pool)
        .await
        .map_err(db_error)?
        .ok_or_else(|| Status::unauthenticated("sign in required"))
    }

    fn precharge_attempt(&self, email: &str, client_ip: &str) -> Result<Instant, Status> {
        let mut attempts = self
            .attempts
            .lock()
            .map_err(|_| Status::unavailable("sign in unavailable"))?;
        let now = Instant::now();

        attempts.by_ip.retain(|_, times| {
            times.retain(|time| now.duration_since(*time) < IP_WINDOW);
            !times.is_empty()
        });
        evict_oldest_if_full(&mut attempts.by_ip, client_ip);
        if attempts
            .by_ip
            .get(client_ip)
            .is_some_and(|times| times.len() >= IP_LIMIT)
        {
            return Err(Status::resource_exhausted("try again later"));
        }

        attempts.by_email.retain(|_, times| {
            times.retain(|time| now.duration_since(*time) < EMAIL_WINDOW);
            !times.is_empty()
        });
        evict_oldest_if_full(&mut attempts.by_email, email);
        if attempts
            .by_email
            .get(email)
            .is_some_and(|times| times.len() >= EMAIL_LIMIT)
        {
            return Err(Status::resource_exhausted("try again later"));
        }

        attempts
            .by_ip
            .entry(client_ip.to_owned())
            .or_default()
            .push(now);
        attempts
            .by_email
            .entry(email.to_owned())
            .or_default()
            .push(now);
        Ok(now)
    }

    fn refund_attempt(&self, email: &str, client_ip: &str, attempt_at: Instant) {
        let Ok(mut attempts) = self.attempts.lock() else {
            return;
        };
        attempts.by_email.remove(email);
        if let Some(ip_times) = attempts.by_ip.get_mut(client_ip) {
            if let Some(pos) = ip_times.iter().rposition(|t| *t == attempt_at) {
                ip_times.remove(pos);
            }
            if ip_times.is_empty() {
                attempts.by_ip.remove(client_ip);
            }
        }
    }
}

fn classify_db_error(err: &sqlx::Error) -> &'static str {
    match err {
        sqlx::Error::PoolTimedOut => "db_timeout",
        sqlx::Error::PoolClosed => "db_pool_closed",
        sqlx::Error::Io(_) | sqlx::Error::Tls(_) => "db_connection",
        sqlx::Error::Database(_) => "db_constraint_or_query",
        _ => "db_query",
    }
}

fn db_error(err: sqlx::Error) -> Status {
    tracing::error!(
        outcome = "workspace_db_error",
        category = classify_db_error(&err)
    );
    Status::unavailable("workspace unavailable")
}

fn valid_item(title: &str, description: &str) -> bool {
    !title.trim().is_empty() && title.chars().count() <= 200 && description.chars().count() <= 2_000
}

fn item(row: sqlx::postgres::PgRow) -> Item {
    Item {
        id: row.get::<i64, _>("id").to_string(),
        title: row.get("title"),
        description: row.get("description"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn item_id(value: &str) -> Result<i64, Status> {
    value
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or_else(|| Status::invalid_argument("invalid item id"))
}

const ITEM_FIELDS: &str = r#"id, title, description, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at"#;

#[tonic::async_trait]
impl WorkspaceService for Workspace {
    #[tracing::instrument(skip_all, name = "grpc.workspace.sign_in")]
    async fn sign_in(
        &self,
        request: Request<SignInRequest>,
    ) -> Result<Response<SignInResponse>, Status> {
        let started = start_call(request.metadata());
        let has_browser_headers = request.metadata().get("origin").is_some()
            || request.metadata().get("sec-fetch-site").is_some();
        let client_ip = self.client_ip(&request);
        let input = request.into_inner();
        let result = async {
            if input.issue_bearer_token && has_browser_headers {
                return Err(Status::permission_denied(
                    "bearer token disallowed for browser requests",
                ));
            }
            let email = input.email.trim().to_lowercase();
            if email.is_empty() || email.len() > 254 || input.password.len() > 1024 {
                tracing::warn!(outcome = "workspace_sign_in_failed");
                return Err(Status::unauthenticated("invalid credentials"));
            }
            let attempt_at = self.precharge_attempt(&email, &client_ip).inspect_err(|_| {
                tracing::warn!(outcome = "workspace_sign_in_limited");
            })?;
            let found = sqlx::query_as::<_, (i64, String)>(
                "SELECT id, password_hash FROM workspace_users WHERE email = $1",
            )
            .persistent(self.persistent_statements)
            .bind(&email)
            .fetch_optional(&self.pool)
            .await
            .map_err(db_error)?;
            let hash = found
                .as_ref()
                .map_or_else(|| self.dummy_hash.to_string(), |(_, hash)| hash.clone());
            let permit = tokio::time::timeout(
                Duration::from_secs(2),
                self.hash_permits.clone().acquire_owned(),
            )
            .await
            .map_err(|_| Status::resource_exhausted("try again later"))?
            .map_err(|_| Status::unavailable("sign in unavailable"))?;
            let password = input.password;
            let valid = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                PasswordHash::new(&hash).ok().is_some_and(|parsed| {
                    Argon2::default()
                        .verify_password(password.as_bytes(), &parsed)
                        .is_ok()
                })
            })
            .await
            .map_err(|_| Status::unavailable("sign in unavailable"))?;

            let (id, _) = found.filter(|_| valid).ok_or_else(|| {
                tracing::warn!(outcome = "workspace_sign_in_failed");
                Status::unauthenticated("invalid credentials")
            })?;

            let mut token = [0_u8; 32];
            OsRng.fill_bytes(&mut token);
            let token_hex = hex::encode(token);
            let hash = Sha256::digest(token).to_vec();
            sqlx::query(
                "INSERT INTO workspace_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '7 days')",
            )
            .persistent(self.persistent_statements)
            .bind(hash)
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(db_error)?;
            self.session_created.store(true, Ordering::Release);
            self.refund_attempt(&email, &client_ip, attempt_at);

            let session = Some(Session {
                id: id.to_string(),
                email,
            });
            if input.issue_bearer_token {
                Ok(Response::new(SignInResponse {
                    session,
                    session_token: token_hex,
                }))
            } else {
                let mut response = Response::new(SignInResponse {
                    session,
                    session_token: String::new(),
                });
                response.metadata_mut().insert(
                    "set-cookie",
                    self.cookie(&token_hex, 604_800)
                        .parse()
                        .map_err(|_| Status::internal("session unavailable"))?,
                );
                Ok(response)
            }
        }
        .await;
        self.telemetry.observe(
            "kankal.workspace.v1.WorkspaceService/SignIn",
            started,
            &result,
        );
        result
    }

    #[tracing::instrument(skip_all, name = "grpc.workspace.get_session")]
    async fn get_session(
        &self,
        request: Request<GetSessionRequest>,
    ) -> Result<Response<GetSessionResponse>, Status> {
        let started = start_call(request.metadata());
        let result = async {
            let (id, email) = self.user(&request).await?;
            Ok(Response::new(GetSessionResponse {
                session: Some(Session {
                    id: id.to_string(),
                    email,
                }),
            }))
        }
        .await;
        self.telemetry.observe(
            "kankal.workspace.v1.WorkspaceService/GetSession",
            started,
            &result,
        );
        result
    }

    #[tracing::instrument(skip_all, name = "grpc.workspace.sign_out")]
    async fn sign_out(
        &self,
        request: Request<SignOutRequest>,
    ) -> Result<Response<SignOutResponse>, Status> {
        let started = start_call(request.metadata());
        let used_bearer = request.metadata().get("authorization").is_some();
        let result = async {
            let hash = self
                .token(&request)
                .ok_or_else(|| Status::unauthenticated("sign in required"))?;
            sqlx::query("DELETE FROM workspace_sessions WHERE token_hash = $1")
                .persistent(self.persistent_statements)
                .bind(hash)
                .execute(&self.pool)
                .await
                .map_err(db_error)?;
            let mut response = Response::new(SignOutResponse {});
            if !used_bearer {
                response.metadata_mut().insert(
                    "set-cookie",
                    self.cookie("", 0)
                        .parse()
                        .map_err(|_| Status::internal("session unavailable"))?,
                );
            }
            Ok(response)
        }
        .await;
        self.telemetry.observe(
            "kankal.workspace.v1.WorkspaceService/SignOut",
            started,
            &result,
        );
        result
    }

    #[tracing::instrument(skip_all, name = "grpc.workspace.list_items")]
    async fn list_items(
        &self,
        request: Request<ListItemsRequest>,
    ) -> Result<Response<ListItemsResponse>, Status> {
        let started = start_call(request.metadata());
        let result = async {
            let (user_id, _) = self.user(&request).await?;
            let input = request.into_inner();
            let limit = if input.limit <= 0 {
                50_i64
            } else {
                i64::from(input.limit.min(100))
            };
            let after_id = if input.after_id.trim().is_empty() {
                0_i64
            } else {
                item_id(input.after_id.trim())?
            };
            let rows = sqlx::query(&format!(
                "SELECT {ITEM_FIELDS} FROM workspace_items WHERE user_id = $1 AND id > $2 ORDER BY id LIMIT $3"
            ))
            .persistent(self.persistent_statements)
            .bind(user_id)
            .bind(after_id)
            .bind(limit + 1)
            .fetch_all(&self.pool)
            .await
            .map_err(db_error)?;

            let has_more = rows.len() > limit as usize;
            let mut items: Vec<Item> = rows
                .into_iter()
                .take(limit as usize)
                .map(item)
                .collect();
            let next_after_id = if has_more {
                items.last().map_or_else(String::new, |last| last.id.clone())
            } else {
                String::new()
            };
            items.shrink_to_fit();
            Ok(Response::new(ListItemsResponse {
                items,
                next_after_id,
            }))
        }
        .await;
        self.telemetry.observe(
            "kankal.workspace.v1.WorkspaceService/ListItems",
            started,
            &result,
        );
        result
    }

    #[tracing::instrument(skip_all, name = "grpc.workspace.create_item")]
    async fn create_item(
        &self,
        request: Request<CreateItemRequest>,
    ) -> Result<Response<CreateItemResponse>, Status> {
        let started = start_call(request.metadata());
        let result = async {
            let (user_id, _) = self.user(&request).await?;
            let input = request.into_inner();
            if !valid_item(&input.title, &input.description) {
                return Err(Status::invalid_argument("invalid item fields"));
            }
            let row = sqlx::query(&format!(
                "INSERT INTO workspace_items (user_id, title, description) VALUES ($1, $2, $3) RETURNING {ITEM_FIELDS}"
            ))
            .persistent(self.persistent_statements)
            .bind(user_id)
            .bind(input.title.trim())
            .bind(input.description.trim())
            .fetch_one(&self.pool)
            .await
            .map_err(db_error)?;
            Ok(Response::new(CreateItemResponse {
                item: Some(item(row)),
            }))
        }
        .await;
        self.telemetry.observe(
            "kankal.workspace.v1.WorkspaceService/CreateItem",
            started,
            &result,
        );
        result
    }

    #[tracing::instrument(skip_all, name = "grpc.workspace.update_item")]
    async fn update_item(
        &self,
        request: Request<UpdateItemRequest>,
    ) -> Result<Response<UpdateItemResponse>, Status> {
        let started = start_call(request.metadata());
        let result = async {
            let (user_id, _) = self.user(&request).await?;
            let input = request.into_inner();
            if !valid_item(&input.title, &input.description) {
                return Err(Status::invalid_argument("invalid item fields"));
            }
            let row = sqlx::query(&format!(
                "UPDATE workspace_items SET title = $3, description = $4, updated_at = now() WHERE user_id = $1 AND id = $2 RETURNING {ITEM_FIELDS}"
            ))
            .persistent(self.persistent_statements)
            .bind(user_id)
            .bind(item_id(&input.id)?)
            .bind(input.title.trim())
            .bind(input.description.trim())
            .fetch_optional(&self.pool)
            .await
            .map_err(db_error)?
            .ok_or_else(|| Status::not_found("item not found"))?;
            Ok(Response::new(UpdateItemResponse {
                item: Some(item(row)),
            }))
        }
        .await;
        self.telemetry.observe(
            "kankal.workspace.v1.WorkspaceService/UpdateItem",
            started,
            &result,
        );
        result
    }

    #[tracing::instrument(skip_all, name = "grpc.workspace.delete_item")]
    async fn delete_item(
        &self,
        request: Request<DeleteItemRequest>,
    ) -> Result<Response<DeleteItemResponse>, Status> {
        let started = start_call(request.metadata());
        let result = async {
            let (user_id, _) = self.user(&request).await?;
            let id = item_id(&request.into_inner().id)?;
            let done = sqlx::query("DELETE FROM workspace_items WHERE user_id = $1 AND id = $2")
                .persistent(self.persistent_statements)
                .bind(user_id)
                .bind(id)
                .execute(&self.pool)
                .await
                .map_err(db_error)?;
            if done.rows_affected() == 0 {
                return Err(Status::not_found("item not found"));
            }
            Ok(Response::new(DeleteItemResponse {}))
        }
        .await;
        self.telemetry.observe(
            "kankal.workspace.v1.WorkspaceService/DeleteItem",
            started,
            &result,
        );
        result
    }
}
