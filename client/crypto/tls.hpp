#pragma once
#include <cstring>
#include <ctime>
#include <memory>
#include <emscripten/emscripten.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <sframe/sframe.h>

// Each peer worker owns its own TLS context, handshake and traffic keys.
namespace {
constexpr int capacity = 32768;
constexpr int certificate_limit = 16384;
unsigned char input[capacity], output[capacity + sframe::Context::max_overhead];
std::unique_ptr<SSL_CTX, decltype(&SSL_CTX_free)> ctx(nullptr, SSL_CTX_free);
std::unique_ptr<SSL, decltype(&SSL_free)> tls(nullptr, SSL_free);
std::unique_ptr<X509, decltype(&X509_free)> pinned(nullptr, X509_free);
unsigned char pinned_digest[32];
bool client = false, authenticated = false;
bool valid(int n) { return n > 0 && n <= capacity; }
int waiting(int result) {
    const int err = SSL_get_error(tls.get(), result);
    return err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE ? 0 : -1;
}
}

#define API extern "C" EMSCRIPTEN_KEEPALIVE
API unsigned char* inbuf() { return input; }
API unsigned char* outbuf() { return output; }
API const char* provider_error() { return ERR_error_string(ERR_peek_last_error(), nullptr); }
API const char* version() { return OpenSSL_version(OPENSSL_VERSION); }

// RFC 9605 Appendix C, suite 0x0005. This context never holds a peer key.
API int sframe_known_answer() {
    sframe::Context vector(sframe::CipherSuite::AES_GCM_256_SHA512);
    unsigned char key[16], plain[64];
    for (unsigned i = 0; i < sizeof(key); ++i) key[i] = i;
    const unsigned char metadata[] = "IETF SFrame WG", expected[] = "draft-ietf-sframe-enc";
    unsigned char sealed[] = {
        0x99,0x01,0x23,0x45,0x67,0x94,0xf5,0x09,0xd3,0x6e,0x9b,0xea,0xcb,0x0e,0x26,0x1d,
        0x99,0xc7,0xd1,0xe9,0x72,0xf1,0xfe,0xd7,0x87,0xd4,0x04,0x9f,0x17,0xca,0x21,0x35,
        0x3c,0x1c,0xc2,0x4d,0x56,0xce,0xab,0xce,0xd2,0x79
    };
    if (vector.add_key(0x123, sframe::KeyUsage::unprotect, key).is_err()) return 0;
    const sframe::input_bytes aad{metadata, sizeof(metadata)-1};
    auto opened = vector.unprotect(plain, sealed, aad);
    if (opened.is_err()) return 0;
    auto bytes = opened.value();
    if (bytes.size() != sizeof(expected)-1 || std::memcmp(bytes.data(), expected, bytes.size()) != 0) return 0;
    sealed[sizeof(sealed)-1] ^= 1;
    return vector.unprotect(plain, sealed, aad).is_err();
}

namespace {
using Key = std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)>;
using Certificate = std::unique_ptr<X509, decltype(&X509_free)>;
Key generate_key() {
    std::unique_ptr<EVP_PKEY_CTX, decltype(&EVP_PKEY_CTX_free)> gen(
        EVP_PKEY_CTX_new_from_name(nullptr, "ML-DSA-65", nullptr), EVP_PKEY_CTX_free);
    EVP_PKEY* raw = nullptr;
    if (!gen || EVP_PKEY_keygen_init(gen.get()) <= 0 || EVP_PKEY_generate(gen.get(), &raw) <= 0) {
        EVP_PKEY_free(raw);
        raw = nullptr;
    }
    return Key(raw, EVP_PKEY_free);
}
bool set_leaf_names(X509* cert) {
    std::unique_ptr<X509_NAME, decltype(&X509_NAME_free)> name(X509_NAME_new(), X509_NAME_free);
    return name && X509_NAME_add_entry_by_txt(name.get(), "CN", MBSTRING_ASC,
        reinterpret_cast<const unsigned char*>("Sendie peer"), -1, -1, 0) &&
        X509_set_subject_name(cert, name.get()) && X509_set_issuer_name(cert, name.get());
}
Certificate make_leaf(EVP_PKEY* key, long not_before, long not_after) {
    Certificate cert(X509_new(), X509_free);
    time_t now = std::time(nullptr);
    if (!key || !cert || now == static_cast<time_t>(-1) || !X509_set_version(cert.get(), 2) ||
        !ASN1_INTEGER_set(X509_get_serialNumber(cert.get()), 1) ||
        !X509_time_adj(X509_getm_notBefore(cert.get()), not_before, &now) ||
        !X509_time_adj(X509_getm_notAfter(cert.get()), not_after, &now) ||
        !X509_set_pubkey(cert.get(), key) || !set_leaf_names(cert.get()) ||
        !X509_sign(cert.get(), key, nullptr)) cert.reset();
    return cert;
}
int encode_leaf(X509* cert) {
    const int n = cert ? i2d_X509(cert, nullptr) : -1;
    if (n <= 0 || n > certificate_limit) return -1;
    unsigned char* dst = output;
    return i2d_X509(cert, &dst) == n ? n : -1;
}
bool install_identity(X509* cert, EVP_PKEY* key) {
    if (ctx || !cert || !key) return false;
    decltype(ctx) fresh(SSL_CTX_new(TLS_method()), SSL_CTX_free);
    if (!fresh || !SSL_CTX_set_min_proto_version(fresh.get(), TLS1_3_VERSION) ||
        !SSL_CTX_set_max_proto_version(fresh.get(), TLS1_3_VERSION) ||
        !SSL_CTX_set1_groups_list(fresh.get(), "X25519MLKEM768") ||
        !SSL_CTX_set1_sigalgs_list(fresh.get(), "mldsa65") ||
        !SSL_CTX_set_ciphersuites(fresh.get(), "TLS_AES_256_GCM_SHA384") ||
        !SSL_CTX_set_max_send_fragment(fresh.get(), 16000) ||
        !SSL_CTX_set_num_tickets(fresh.get(), 0) ||
        !SSL_CTX_use_certificate(fresh.get(), cert) || !SSL_CTX_use_PrivateKey(fresh.get(), key) ||
        !SSL_CTX_check_private_key(fresh.get())) return false;
    SSL_CTX_set_verify(fresh.get(), SSL_VERIFY_PEER | SSL_VERIFY_FAIL_IF_NO_PEER_CERT, nullptr);
    SSL_CTX_set_session_cache_mode(fresh.get(), SSL_SESS_CACHE_OFF);
    SSL_CTX_set_max_cert_list(fresh.get(), capacity);
    ctx = std::move(fresh);
    return true;
}
}

API int identity() {
    if (ctx) return -1;
    auto key = generate_key();
    auto cert = make_leaf(key.get(), -60, 3600);
    return install_identity(cert.get(), key.get()) ? encode_leaf(cert.get()) : -1;
}

API int start(int host, int n) {
    if (!ctx || tls || !valid(n)) return -1;
    const unsigned char* src = input;
    pinned.reset(d2i_X509(nullptr, &src, n));
    unsigned int len = 0;
    if (!pinned || src != input + n || !EVP_Digest(input, n, pinned_digest, &len, EVP_sha256(), nullptr) ||
        len != sizeof(pinned_digest) || !X509_STORE_add_cert(SSL_CTX_get_cert_store(ctx.get()), pinned.get())) return -1;
    tls.reset(SSL_new(ctx.get()));
    if (!tls) return -1;
    BIO* read = BIO_new(BIO_s_mem());
    BIO* write = BIO_new(BIO_s_mem());
    if (!read || !write) { BIO_free(read); BIO_free(write); return -1; }
    SSL_set_bio(tls.get(), read, write);
    client = host != 0;
    if (client) SSL_set_connect_state(tls.get()); else SSL_set_accept_state(tls.get());
    return 1;
}

API int handshake() {
    if (!tls) return -1;
    ERR_clear_error();
    int r = SSL_do_handshake(tls.get());
    if (r != 1) return waiting(r);
    X509* peer = SSL_get0_peer_certificate(tls.get());
    unsigned char digest[EVP_MAX_MD_SIZE];
    unsigned int len = 0;
    authenticated = !SSL_session_reused(tls.get()) && SSL_version(tls.get()) == TLS1_3_VERSION &&
        peer && SSL_get_verify_result(tls.get()) == X509_V_OK && X509_digest(peer, EVP_sha256(), digest, &len) &&
        len == sizeof(pinned_digest) && CRYPTO_memcmp(digest, pinned_digest, len) == 0;
    return authenticated ? 1 : -1;
}
API const char* group_name() { return SSL_get0_group_name(tls.get()); }
API const char* cipher_name() { return SSL_get_cipher_name(tls.get()); }
API const char* peer_sig() {
    const char* name = nullptr;
    return SSL_get0_peer_signature_name(tls.get(), &name) ? name : nullptr;
}
API int feed(int n) {
    if (!tls) return -1;
    BIO* bio = SSL_get_rbio(tls.get());
    if (!valid(n) || BIO_ctrl_pending(bio) + n > 2 * capacity) return -1;
    return BIO_write(bio, input, n) == n ? n : -1;
}
API int send_app(int n) {
    if (!authenticated) return -1;
    size_t written = 0;
    return valid(n) && SSL_write_ex(tls.get(), input, n, &written) && written == static_cast<size_t>(n) ? n : -1;
}
API int read_app() {
    if (!authenticated) return -1;
    ERR_clear_error();
    size_t n = 0;
    int r = SSL_read_ex(tls.get(), output, capacity, &n);
    return r == 1 ? static_cast<int>(n) : waiting(r);
}
