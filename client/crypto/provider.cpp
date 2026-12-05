#include "tls.hpp"
#include "header.h" // The pinned SFrame library's own RFC 9605 header parser.
#include <openssl/core_names.h>
#include <openssl/params.h>
#include <algorithm>
#include <array>
#include <new>

namespace {
constexpr int max_plaintext = 16 * 1024 * 1024;
constexpr int max_frame = max_plaintext + sframe::Context::max_overhead;
constexpr int wire_limit = 16384;
constexpr int proof_size = 32;
constexpr int sources = 4;
constexpr long room_lifetime = 24 * 60 * 60;
constexpr long room_clock_skew = 10 * 60;
unsigned char room_seed[32]; // FIPS 204 seed, never a TLS or SFrame traffic key.
unsigned char expected[proof_size], epoch[32];
bool bound = false, confirmed = false;

template<size_t N>
bool export32(unsigned char* dst, const char (&label)[N], const unsigned char* context, size_t size) {
    return SSL_export_keying_material(tls.get(), dst, 32, label, N - 1, context, size, 1) == 1;
}

struct ReplayWindow {
    uint64_t highest = 0, seen = 0;
    bool admits(uint64_t counter) const {
        if (counter > highest) return true;
        const auto offset = highest - counter;
        return offset < 64 && !(seen & (UINT64_C(1) << offset));
    }
    void accept(uint64_t counter) {
        if (counter > highest) {
            const auto advance = counter - highest;
            seen = advance >= 64 ? 0 : seen << advance;
            highest = counter;
        }
        seen |= UINT64_C(1) << (highest - counter);
    }
};
struct Slot { int id = 0; ReplayWindow replay; };
Slot slots[2][sources];
int last_id[2] = {};
sframe::Context media(sframe::CipherSuite::AES_GCM_256_SHA512);
bool valid_slot(int receive, int source, int id) {
    return confirmed && (receive == 0 || receive == 1) && source >= 0 && source < sources &&
        id > 0 && id <= 32767 && (id % 2 != 0) == (client != (receive != 0));
}

// Shared between transforms in this single-threaded worker. Audio-only peers
// do not each reserve two 16 MiB video buffers.
std::unique_ptr<unsigned char[]> frames;
int half = 0, prepared = 0;
}

API unsigned char* room_seedbuf() { return room_seed; }
API void clear_room_seed() { OPENSSL_cleanse(room_seed, sizeof(room_seed)); }

API int room_identity() {
    if (ctx) return -1;
    auto key = generate_key();
    auto cert = make_leaf(key.get(), -room_clock_skew, room_lifetime + room_clock_skew);
    const int n = encode_leaf(cert.get());
    size_t len = 0;
    if (n < 0 || EVP_PKEY_get_octet_string_param(key.get(), OSSL_PKEY_PARAM_ML_DSA_SEED,
        room_seed, sizeof(room_seed), &len) != 1 || len != sizeof(room_seed)) {
        clear_room_seed();
        return -1;
    }
    return n;
}

API int import_identity(int n, int seed_len) {
    if (ctx || n <= 0 || n > certificate_limit || seed_len != static_cast<int>(sizeof(room_seed))) return -1;
    const unsigned char* src = input;
    Certificate cert(d2i_X509(nullptr, &src, n), X509_free);
    if (!cert || src != input + n || X509_get_version(cert.get()) != 2 ||
        X509_get_signature_nid(cert.get()) != NID_ML_DSA_65 || X509_get_ext_count(cert.get()) != 0) return -1;
    auto* pub = X509_get0_pubkey(cert.get());
    const auto* before = X509_get0_notBefore(cert.get());
    const auto* after = X509_get0_notAfter(cert.get());
    int days, seconds, parameter_type;
    X509_ALGOR_get0(nullptr, &parameter_type, nullptr, X509_get0_tbs_sigalg(cert.get()));
    if (!pub || !EVP_PKEY_is_a(pub, "ML-DSA-65") || parameter_type != V_ASN1_UNDEF ||
        X509_cmp_current_time(before) != -1 || X509_cmp_current_time(after) != 1 ||
        !ASN1_TIME_diff(&days, &seconds, before, after) || days != 1 || seconds != 2 * room_clock_skew ||
        X509_self_signed(cert.get(), 1) != 1) return -1;

    std::unique_ptr<EVP_PKEY_CTX, decltype(&EVP_PKEY_CTX_free)> importer(
        EVP_PKEY_CTX_new_from_name(nullptr, "ML-DSA-65", nullptr), EVP_PKEY_CTX_free);
    OSSL_PARAM params[] = {
        OSSL_PARAM_construct_octet_string(OSSL_PKEY_PARAM_ML_DSA_SEED, room_seed, sizeof(room_seed)),
        OSSL_PARAM_construct_end(),
    };
    EVP_PKEY* raw = nullptr;
    const bool imported = importer && EVP_PKEY_fromdata_init(importer.get()) > 0 &&
        EVP_PKEY_fromdata(importer.get(), &raw, EVP_PKEY_KEYPAIR, params) > 0;
    Key key(raw, EVP_PKEY_free);
    if (!imported || !X509_check_private_key(cert.get(), key.get())) return -1;

    // d2i_X509 accepts BER and caches the original signed body and names. Rebuild
    // the room profile's names, SPKI and TBS before comparing the complete DER.
    if (!set_leaf_names(cert.get()) || !X509_set_pubkey(cert.get(), key.get()) ||
        !ASN1_TIME_normalize(X509_getm_notBefore(cert.get())) || !ASN1_TIME_normalize(X509_getm_notAfter(cert.get())) ||
        i2d_re_X509_tbs(cert.get(), nullptr) <= 0 || encode_leaf(cert.get()) != n ||
        CRYPTO_memcmp(input, output, n) != 0 || !install_identity(cert.get(), key.get())) return -1;
    return n;
}

API const char* protocol_name() { return SSL_get_version(tls.get()); }
API int drain_record() {
    if (!tls) return -1;
    BIO* bio = SSL_get_wbio(tls.get());
    char* ptr = nullptr;
    const long pending = BIO_get_mem_data(bio, &ptr);
    if (!pending) return 0;
    if (pending < 5) return -1;
    const auto* hdr = reinterpret_cast<const unsigned char*>(ptr);
    const int len = 5 + (hdr[3] << 8) + hdr[4];
    if (len > wire_limit || len > pending) return -1;
    return BIO_read(bio, output, len) == len ? len : -1;
}

API int bind_context(int n) {
    if (!authenticated || bound || n <= 0 || n > 8192) return -1;
    // Distinct proof labels prevent reflecting the other role's proof.
    if (!export32(client ? output : expected, "EXPORTER-Sendie-v2-client-confirmation", input, n) ||
        !export32(client ? expected : output, "EXPORTER-Sendie-v2-server-confirmation", input, n) ||
        !export32(epoch, "EXPORTER-Sendie-v2-SFrame-epoch", input, n)) return -1;
    bound = true;
    return proof_size;
}
API int verify_context(int n) {
    if (!bound || confirmed || n != proof_size || CRYPTO_memcmp(input, expected, proof_size) != 0) return -1;
    OPENSSL_cleanse(expected, sizeof(expected));
    confirmed = true;
    return 1;
}

API int install_media(int receive, int source, int id) {
    if (!valid_slot(receive, source, id) || id <= last_id[receive]) return -1;
    // Epoch (fresh, context-bound TLS exporter), sender role, source and KID.
    std::array<unsigned char, sizeof(epoch) + 4> context;
    std::copy_n(epoch, sizeof(epoch), context.begin());
    context[32] = id % 2;
    context[33] = static_cast<unsigned char>(source);
    context[34] = static_cast<unsigned char>(id >> 8);
    context[35] = static_cast<unsigned char>(id);
    unsigned char key[32];
    if (!export32(key, "EXPORTER-Sendie-v2-SFrame-AES-256-GCM", context.data(), context.size())) return -1;
    auto added = media.add_key(id, receive ? sframe::KeyUsage::unprotect : sframe::KeyUsage::protect, key);
    OPENSSL_cleanse(key, sizeof(key));
    if (added.is_err()) return -1;
    auto& slot = slots[receive][source];
    if (slot.id) media.remove_key(slot.id);
    slot = Slot{id, {}};
    last_id[receive] = id;
    return 1;
}

API unsigned char* prepare_frame(int n) {
    if (!confirmed || n <= 0 || n > max_frame) return nullptr;
    const int need = std::min(max_frame, n + static_cast<int>(sframe::Context::max_overhead));
    if (need > half) {
        frames.reset();
        half = std::min(max_frame, std::max((need + 4095) & ~4095, 2 * half));
        frames.reset(new (std::nothrow) unsigned char[2 * half]);
        if (!frames) { half = 0; return nullptr; }
    }
    prepared = n;
    return frames.get();
}
API unsigned char* frame_output() { return frames.get() + half; }
API int media_frame(int receive, int source, int id, int n) {
    if (!valid_slot(receive, source, id) || !frames || n <= 0 || n != prepared) return -1;
    prepared = 0;
    auto& slot = slots[receive][source];
    if (slot.id != id) return -1;
    sframe::input_bytes src{frames.get(), static_cast<size_t>(n)};
    sframe::output_bytes dst{frame_output(), static_cast<size_t>(half)};
    if (!receive) {
        if (n > max_plaintext) return -1;
        auto sealed = media.protect(id, dst, src, {});
        return sealed.is_err() ? -1 : static_cast<int>(sealed.value().size());
    }
    auto parsed = sframe::Header::parse(src);
    if (parsed.is_err()) return -1;
    const auto hdr = parsed.value();
    const int size = n - static_cast<int>(hdr.size()) - 16; // suite 5's authentication tag
    if (hdr.key_id != static_cast<sframe::KeyID>(id) || size <= 0 || size > max_plaintext) return -1;
    if (!slot.replay.admits(hdr.counter)) return 0;
    auto opened = media.unprotect(dst, src, {});
    if (opened.is_err() || opened.value().size() != static_cast<size_t>(size)) return -1;
    slot.replay.accept(hdr.counter); // An unauthenticated counter never advances the window.
    return size;
}
