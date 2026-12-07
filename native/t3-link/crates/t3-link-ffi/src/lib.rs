use std::ffi::{CStr, CString, c_char};
use std::sync::{Mutex, OnceLock};

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::{jboolean, jstring};
use t3_link_core::config::{NodeConfig, claim_pair_invite_uri};
use t3_link_core::node_agent::{RunningNodeAgent, start_node_agent};
use tokio::runtime::Runtime;

struct EmbeddedInstance {
    runtime: Runtime,
    agent: RunningNodeAgent,
}

static INSTANCE: OnceLock<Mutex<Option<EmbeddedInstance>>> = OnceLock::new();

fn slot() -> &'static Mutex<Option<EmbeddedInstance>> {
    INSTANCE.get_or_init(|| Mutex::new(None))
}

fn start_from_json(config_json: &str) -> Result<String, String> {
    let mut cfg: NodeConfig =
        serde_json::from_str(config_json).map_err(|e| format!("invalid config JSON: {e}"))?;
    if cfg.local_http_bind.is_none() {
        cfg.local_http_bind = Some("127.0.0.1:0".to_owned());
    }
    stop_internal();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .thread_name("t3-link-ffi")
        .build()
        .map_err(|e| format!("failed to create tokio runtime: {e}"))?;

    let agent = match runtime.block_on(start_node_agent(cfg.clone())) {
        Ok(a) => a,
        Err(_) if cfg.local_http_bind.as_deref() != Some("127.0.0.1:0") => {
            cfg.local_http_bind = Some("127.0.0.1:0".to_owned());
            runtime
                .block_on(start_node_agent(cfg))
                .map_err(|e| format!("failed to start t3-link agent: {e}"))?
        }
        Err(e) => return Err(format!("failed to start t3-link agent: {e}")),
    };
    let local_url = agent
        .local_http_addr
        .map(|a| format!("http://{a}"))
        .ok_or_else(|| "local_http_bind was not created".to_owned())?;

    let mut guard = slot().lock().expect("ffi slot mutex poisoned");
    *guard = Some(EmbeddedInstance { runtime, agent });
    Ok(local_url)
}

fn rebind_internal() -> Result<(), String> {
    let guard = slot().lock().expect("ffi slot mutex poisoned");
    let Some(inst) = guard.as_ref() else {
        return Err("t3-link is not started".into());
    };
    let _enter = inst.runtime.enter();
    inst.agent.rebind_network().map_err(|e| e.to_string())
}

fn status_json_internal() -> String {
    let guard = slot().lock().expect("ffi slot mutex poisoned");
    let Some(inst) = guard.as_ref() else {
        return r#"{"started":false,"connected":false}"#.to_owned();
    };
    let st = inst.runtime.block_on(inst.agent.status());
    serde_json::to_string(&st).unwrap_or_else(|_| r#"{"started":true}"#.to_owned())
}

fn claim_invite_internal(uri: &str) -> Result<String, String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("failed to create tokio runtime: {e}"))?;
    runtime
        .block_on(claim_pair_invite_uri(uri))
        .map_err(|e| e.to_string())
}

fn stop_internal() {
    let mut guard = slot().lock().expect("ffi slot mutex poisoned");
    if let Some(prev) = guard.take() {
        prev.agent.shutdown();
        drop(prev.runtime);
    }
}

/// Starts the embedded `t3-link` client proxy from a JSON-encoded `NodeConfig`.
/// Returns a newly allocated UTF-8 string `"http://127.0.0.1:<port>"` (or `"ERROR: ..."`).
/// Caller must free the returned string with `t3_link_free_string`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn t3_link_start(config_json: *const c_char) -> *mut c_char {
    if config_json.is_null() {
        return to_c_string("ERROR: config_json was null");
    }
    let raw = match unsafe { CStr::from_ptr(config_json) }.to_str() {
        Ok(s) => s,
        Err(e) => return to_c_string(&format!("ERROR: invalid UTF-8: {e}")),
    };
    match start_from_json(raw) {
        Ok(url) => to_c_string(&url),
        Err(err) => to_c_string(&format!("ERROR: {err}")),
    }
}

/// Redeems a single-use `t3code://link-pair?...` URI over cert-pinned PQ QUIC/TLS and returns
/// the JSON-encoded `NodeConfig` (or `"ERROR: ..."`). Free with `t3_link_free_string`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn t3_link_claim_invite(uri: *const c_char) -> *mut c_char {
    if uri.is_null() {
        return to_c_string("ERROR: uri was null");
    }
    let raw = match unsafe { CStr::from_ptr(uri) }.to_str() {
        Ok(s) => s,
        Err(e) => return to_c_string(&format!("ERROR: invalid UTF-8: {e}")),
    };
    match claim_invite_internal(raw) {
        Ok(json) => to_c_string(&json),
        Err(err) => to_c_string(&format!("ERROR: {err}")),
    }
}

/// Triggers live QUIC connection migration after a Wi-Fi ↔ cellular change or OS resume.
#[unsafe(no_mangle)]
pub extern "C" fn t3_link_rebind_network() -> bool {
    rebind_internal().is_ok()
}

/// Returns current connection status as a JSON string. Free with `t3_link_free_string`.
#[unsafe(no_mangle)]
pub extern "C" fn t3_link_status_json() -> *mut c_char {
    to_c_string(&status_json_internal())
}

/// Stops the embedded `t3-link` instance if running.
#[unsafe(no_mangle)]
pub extern "C" fn t3_link_stop() {
    stop_internal();
}

/// Frees a string returned by `t3_link_start` or `t3_link_status_json`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn t3_link_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(unsafe { CString::from_raw(ptr) });
    }
}

fn to_c_string(s: &str) -> *mut c_char {
    CString::new(s.replace('\0', ""))
        .expect("nul stripped")
        .into_raw()
}

// --- Android JNI bindings for `codes.t3.android.protocol.T3LinkNative` ---

#[unsafe(no_mangle)]
pub extern "system" fn Java_codes_t3_android_protocol_T3LinkNative_nativeStart(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    config_json: JString<'_>,
) -> jstring {
    let input: String = match env.get_string(&config_json) {
        Ok(s) => s.into(),
        Err(e) => {
            return env
                .new_string(format!("ERROR: {e}"))
                .map(|s| s.into_raw())
                .unwrap_or(std::ptr::null_mut());
        }
    };
    let out = match start_from_json(&input) {
        Ok(url) => url,
        Err(err) => format!("ERROR: {err}"),
    };
    env.new_string(out)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_codes_t3_android_protocol_T3LinkNative_nativeRebindNetwork(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
) -> jboolean {
    u8::from(rebind_internal().is_ok())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_codes_t3_android_protocol_T3LinkNative_nativeStatusJson(
    env: JNIEnv<'_>,
    _class: JClass<'_>,
) -> jstring {
    env.new_string(status_json_internal())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_codes_t3_android_protocol_T3LinkNative_nativeClaimInvite(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    uri: JString<'_>,
) -> jstring {
    let input: String = match env.get_string(&uri) {
        Ok(s) => s.into(),
        Err(e) => {
            return env
                .new_string(format!("ERROR: {e}"))
                .map(|s| s.into_raw())
                .unwrap_or(std::ptr::null_mut());
        }
    };
    let out = match claim_invite_internal(&input) {
        Ok(json) => json,
        Err(err) => format!("ERROR: {err}"),
    };
    env.new_string(out)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_codes_t3_android_protocol_T3LinkNative_nativeStop(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
) {
    stop_internal();
}
