use std::io::BufRead as _;

use kankal_grpc::workspace::{create_account, ensure_account};

#[tokio::main]
async fn main() {
    if let Err(message) = run().await {
        eprintln!("{message}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), &'static str> {
    let mut password_stdin = false;
    let mut if_absent = false;
    let mut email: Option<String> = None;

    for arg in std::env::args().skip(1) {
        match arg.as_str() {
            "--password-stdin" => password_stdin = true,
            "--if-absent" => if_absent = true,
            value if !value.starts_with('-') && email.is_none() => {
                email = Some(value.to_owned());
            }
            _ => {
                return Err(
                    "usage: create-workspace-account [--if-absent] [--password-stdin] EMAIL",
                );
            }
        }
    }

    let email =
        email.ok_or("usage: create-workspace-account [--if-absent] [--password-stdin] EMAIL")?;
    let url =
        std::env::var("KANKAL_DATABASE_URL").map_err(|_| "KANKAL_DATABASE_URL is required")?;

    let password = if password_stdin {
        let mut line = String::new();
        std::io::stdin()
            .lock()
            .read_line(&mut line)
            .map_err(|_| "cannot read password from stdin")?;
        line.trim_end_matches(&['\r', '\n'][..]).to_owned()
    } else {
        let first = rpassword::prompt_password("Password: ").map_err(|_| "cannot read password")?;
        let confirm =
            rpassword::prompt_password("Confirm password: ").map_err(|_| "cannot read password")?;
        if first != confirm {
            return Err("passwords do not match");
        }
        first
    };

    let pool = sqlx::PgPool::connect(&url)
        .await
        .map_err(|_| "database connection failed")?;
    sqlx::migrate!()
        .run(&pool)
        .await
        .map_err(|_| "database migration failed")?;

    if if_absent {
        let created = ensure_account(&pool, &email, &password).await?;
        if created {
            println!("Account created.");
        }
    } else {
        create_account(&pool, &email, &password).await?;
        println!("Account created.");
    }
    Ok(())
}
