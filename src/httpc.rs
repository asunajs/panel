//! 面板自己的 HTTP 客户端：出站（outbound）与通知渠道共用一份连接池。
//!
//! 为什么不再借用 llrt 的那份：llrt 已于 2026-12-07 下线，它的 TLS 配置
//! （跟插件侧对齐、能谈 CBC 套件那套）没有意义了。这里用 rustls + webpki 根证书，
//! 够用、不依赖系统 openssl、也不需要维护「和引擎一致」这件事。
//!
//! 类型就是 hyper 的 legacy Client：调用方照旧构造 http::Request，改动面最小。

use std::convert::Infallible;
use std::sync::OnceLock;

use bytes::Bytes;
use http_body_util::combinators::BoxBody;
use hyper_rustls::HttpsConnector;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;

/// 出站用的客户端类型：请求体是 boxed body，响应体同样 boxed。
pub type HttpClient = Client<HttpsConnector<HttpConnector>, BoxBody<Bytes, Infallible>>;

fn build() -> Result<HttpClient, String> {
    let https = hyper_rustls::HttpsConnectorBuilder::new()
        .with_webpki_roots()
        .https_or_http()
        .enable_http1()
        .build();
    Ok(Client::builder(TokioExecutor::new()).build(https))
}

/// 进程内一份（连接池要复用，不能每次请求新建）。
pub fn client() -> Result<&'static HttpClient, String> {
    static CELL: OnceLock<Result<HttpClient, String>> = OnceLock::new();
    CELL.get_or_init(build).as_ref().map_err(|e| e.clone())
}
