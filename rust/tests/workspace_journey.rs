use kankal_grpc::workspace::{CookieSecurity, IpNet, Workspace, create_account, ensure_account};
use kankal_grpc::workspace_proto::workspace_service_server::WorkspaceService;
use kankal_grpc::workspace_proto::{
    CreateItemRequest, DeleteItemRequest, GetSessionRequest, ListItemsRequest, SignInRequest,
    UpdateItemRequest,
};
use tonic::transport::server::TcpConnectInfo;
use tonic::{Code, Request};

fn with_forwarded_ip<T>(mut req: Request<T>, client_ip: &str) -> Request<T> {
    req.extensions_mut().insert(TcpConnectInfo {
        local_addr: Some("127.0.0.1:50051".parse().expect("local addr")),
        remote_addr: Some("127.0.0.1:54321".parse().expect("proxy addr")),
    });
    req.metadata_mut().insert(
        "x-forwarded-for",
        client_ip.parse().expect("forwarded ip metadata"),
    );
    req
}

#[tokio::test]
#[ignore = "requires an isolated migrated PostgreSQL database in KANKAL_TEST_DATABASE_URL"]
async fn workspace_access_is_scoped_to_signed_in_users() {
    let database_url = std::env::var("KANKAL_TEST_DATABASE_URL").expect("test database URL");
    let pool = sqlx::PgPool::connect(&database_url)
        .await
        .expect("connect test database");
    let db_name: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(&pool)
        .await
        .expect("read current_database");
    let is_ci = std::env::var("CI").as_deref() == Ok("true");
    assert!(
        db_name.starts_with("kankal_test_") || is_ci,
        "Refusing to run workspace_journey against non-disposable database '{db_name}'. Use `make check-integration` or a kankal_test_* database."
    );
    sqlx::migrate!()
        .run(&pool)
        .await
        .expect("migrate test database");
    create_account(&pool, "one@example.test", "test-password-one")
        .await
        .expect("create first account");
    create_account(&pool, "two@example.test", "test-password-two")
        .await
        .expect("create second account");
    assert!(
        !ensure_account(&pool, "two@example.test", "test-password-two")
            .await
            .expect("ensure existing account is idempotent")
    );

    let service = Workspace::new(pool.clone(), CookieSecurity::LocalHttp);
    for _ in 0..5 {
        let denied = service
            .sign_in(Request::new(SignInRequest {
                email: "missing@example.test".into(),
                password: "wrong-password".into(),
                issue_bearer_token: false,
            }))
            .await
            .expect_err("invalid credentials rejected");
        assert_eq!(denied.code(), Code::Unauthenticated);
    }
    let limited = service
        .sign_in(Request::new(SignInRequest {
            email: "missing@example.test".into(),
            password: "wrong-password".into(),
            issue_bearer_token: false,
        }))
        .await
        .expect_err("repeated attempts limited");
    assert_eq!(limited.code(), Code::ResourceExhausted);

    let anonymous = service
        .list_items(Request::new(ListItemsRequest::default()))
        .await
        .expect_err("anonymous access rejected");
    assert_eq!(anonymous.code(), Code::Unauthenticated);

    // Browser cookie sign-in must NOT leak session_token in body
    let first = service
        .sign_in(Request::new(SignInRequest {
            email: "one@example.test".into(),
            password: "test-password-one".into(),
            issue_bearer_token: false,
        }))
        .await
        .expect("first sign in");
    assert!(first.get_ref().session_token.is_empty());
    let cookie_header = first
        .metadata()
        .get("set-cookie")
        .expect("session cookie")
        .to_str()
        .expect("ASCII cookie");
    assert!(cookie_header.contains("HttpOnly") && cookie_header.contains("SameSite=Strict"));
    let cookie = cookie_header
        .split(';')
        .next()
        .expect("cookie value")
        .to_owned();

    // Present but invalid authorization header must fail closed without falling back to cookie
    let mut bad_auth_with_cookie = Request::new(GetSessionRequest {});
    bad_auth_with_cookie
        .metadata_mut()
        .insert("authorization", "InvalidScheme".parse().expect("bad auth"));
    bad_auth_with_cookie
        .metadata_mut()
        .insert("cookie", cookie.parse().expect("cookie metadata"));
    assert_eq!(
        service
            .get_session(bad_auth_with_cookie)
            .await
            .expect_err("malformed authorization header must not fall back to cookie")
            .code(),
        Code::Unauthenticated
    );

    // Cross-site Fetch Metadata cookie requests are rejected
    let mut cross_site_session = Request::new(GetSessionRequest {});
    cross_site_session
        .metadata_mut()
        .insert("cookie", cookie.parse().expect("cookie metadata"));
    cross_site_session
        .metadata_mut()
        .insert("sec-fetch-site", "cross-site".parse().expect("fetch site"));
    assert_eq!(
        service
            .get_session(cross_site_session)
            .await
            .expect_err("cross-site cookie request rejected")
            .code(),
        Code::Unauthenticated
    );

    // Browser Origin header must reject opt-in bearer token requests
    let mut browser_bearer = Request::new(SignInRequest {
        email: "one@example.test".into(),
        password: "test-password-one".into(),
        issue_bearer_token: true,
    });
    browser_bearer.metadata_mut().insert(
        "origin",
        "https://app.example.test".parse().expect("origin"),
    );
    assert_eq!(
        service
            .sign_in(browser_bearer)
            .await
            .expect_err("browser cannot request bearer token")
            .code(),
        Code::PermissionDenied
    );

    // Native client opt-in bearer sign-in returns session_token and omits set-cookie
    let native = service
        .sign_in(Request::new(SignInRequest {
            email: "one@example.test".into(),
            password: "test-password-one".into(),
            issue_bearer_token: true,
        }))
        .await
        .expect("native bearer sign in");
    assert!(native.metadata().get("set-cookie").is_none());
    let bearer_token = native.into_inner().session_token;
    assert_eq!(bearer_token.len(), 64);

    let mut bearer_session = Request::new(GetSessionRequest {});
    bearer_session.metadata_mut().insert(
        "authorization",
        format!("Bearer {bearer_token}").parse().expect("bearer"),
    );
    assert_eq!(
        service
            .get_session(bearer_session)
            .await
            .expect("bearer get_session")
            .into_inner()
            .session
            .expect("session")
            .email,
        "one@example.test"
    );

    // Secure cookies use __Host- prefix and pooler mode (.persistent(false)) executes unnamed statements cleanly
    let secure_service =
        Workspace::new(pool.clone(), CookieSecurity::Secure).with_persistent_statements(false);
    let secure_sign_in = secure_service
        .sign_in(Request::new(SignInRequest {
            email: "one@example.test".into(),
            password: "test-password-one".into(),
            issue_bearer_token: false,
        }))
        .await
        .expect("secure sign in");
    let secure_cookie = secure_sign_in
        .metadata()
        .get("set-cookie")
        .expect("secure set-cookie")
        .to_str()
        .expect("ascii");
    assert!(
        secure_cookie.starts_with("__Host-kankal_session=") && secure_cookie.contains("; Secure")
    );

    // Create 3 items and verify cursor pagination
    let mut created_ids = Vec::new();
    for title in ["Private item", "Second item", "Third item"] {
        let mut create = Request::new(CreateItemRequest {
            title: title.into(),
            description: String::new(),
        });
        create
            .metadata_mut()
            .insert("cookie", cookie.parse().expect("cookie metadata"));
        let item = service
            .create_item(create)
            .await
            .expect("create item")
            .into_inner()
            .item
            .expect("item");
        created_ids.push(item.id);
    }

    let mut page1_req = Request::new(ListItemsRequest {
        limit: 2,
        after_id: String::new(),
    });
    page1_req
        .metadata_mut()
        .insert("cookie", cookie.parse().expect("cookie metadata"));
    let page1 = service
        .list_items(page1_req)
        .await
        .expect("page 1")
        .into_inner();
    assert_eq!(page1.items.len(), 2);
    assert!(!page1.next_after_id.is_empty());

    let mut page2_req = Request::new(ListItemsRequest {
        limit: 2,
        after_id: page1.next_after_id,
    });
    page2_req
        .metadata_mut()
        .insert("cookie", cookie.parse().expect("cookie metadata"));
    let page2 = service
        .list_items(page2_req)
        .await
        .expect("page 2")
        .into_inner();
    assert_eq!(page2.items.len(), 1);
    assert!(page2.next_after_id.is_empty());

    // Multi-tenant isolation
    let second = service
        .sign_in(Request::new(SignInRequest {
            email: "two@example.test".into(),
            password: "test-password-two".into(),
            issue_bearer_token: false,
        }))
        .await
        .expect("second sign in");
    let second_cookie = second
        .metadata()
        .get("set-cookie")
        .expect("session cookie")
        .to_str()
        .expect("ASCII cookie")
        .split(';')
        .next()
        .expect("cookie value")
        .to_owned();
    let mut list = Request::new(ListItemsRequest::default());
    list.metadata_mut()
        .insert("cookie", second_cookie.parse().expect("cookie metadata"));
    assert!(
        service
            .list_items(list)
            .await
            .expect("list items")
            .into_inner()
            .items
            .is_empty()
    );

    let first_id = created_ids[0].clone();
    let mut update = Request::new(UpdateItemRequest {
        id: first_id.clone(),
        title: "Changed".into(),
        description: String::new(),
    });
    update
        .metadata_mut()
        .insert("cookie", second_cookie.parse().expect("cookie metadata"));
    assert_eq!(
        service
            .update_item(update)
            .await
            .expect_err("other user cannot update")
            .code(),
        Code::NotFound
    );
    let mut delete = Request::new(DeleteItemRequest { id: first_id });
    delete
        .metadata_mut()
        .insert("cookie", second_cookie.parse().expect("cookie metadata"));
    assert_eq!(
        service
            .delete_item(delete)
            .await
            .expect_err("other user cannot delete")
            .code(),
        Code::NotFound
    );

    // Per-IP rate limiting blocks abusive IP (30 failed/min) WITHOUT locking out other IPs!
    let proxy_service = Workspace::with_trusted_proxies(
        pool,
        CookieSecurity::LocalHttp,
        vec!["127.0.0.0/8".parse::<IpNet>().expect("loopback cidr")],
    );
    for index in 0..30 {
        let req = with_forwarded_ip(
            Request::new(SignInRequest {
                email: format!("unknown{index}@example.test"),
                password: "wrong-password".into(),
                issue_bearer_token: false,
            }),
            "203.0.113.10",
        );
        assert_eq!(
            proxy_service
                .sign_in(req)
                .await
                .expect_err("invalid credentials")
                .code(),
            Code::Unauthenticated
        );
    }
    let blocked_ip = with_forwarded_ip(
        Request::new(SignInRequest {
            email: "another@example.test".into(),
            password: "wrong-password".into(),
            issue_bearer_token: false,
        }),
        "203.0.113.10",
    );
    assert_eq!(
        proxy_service
            .sign_in(blocked_ip)
            .await
            .expect_err("abusive IP rate limited")
            .code(),
        Code::ResourceExhausted
    );

    // Legitimate user on a different IP is NOT locked out!
    let healthy_ip = with_forwarded_ip(
        Request::new(SignInRequest {
            email: "one@example.test".into(),
            password: "test-password-one".into(),
            issue_bearer_token: false,
        }),
        "198.51.100.42",
    );
    assert!(
        proxy_service.sign_in(healthy_ip).await.is_ok(),
        "legitimate user on another IP must not suffer global lockout"
    );
}
