// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

use aes::cipher::{
    array::Array, BlockCipherDecrypt, BlockCipherEncrypt, KeyInit,
};
use des::TdesEde3;
use llrt_buffer::Buffer;
use llrt_encoding::{bytes_from_b64, bytes_from_hex};
use llrt_exceptions::DOMException;
use llrt_utils::{bytes::ObjectBytes, result::ResultExt};
use pkcs8::{DecodePrivateKey, DecodePublicKey};
use rsa::{
    pkcs1::{DecodeRsaPrivateKey, DecodeRsaPublicKey},
    sha2::{Digest, Sha256, Sha384, Sha512},
    Oaep, Pkcs1v15Encrypt, RsaPrivateKey, RsaPublicKey,
};
use rquickjs::{
    class::Trace, function::Opt, prelude::This, Class, Ctx, IntoJs, JsLifetime, Object, Result,
    Value,
};
use sha1::Sha1;

use crate::{
    encoded_bytes,
    hash::HashAlgorithm,
    provider::{CryptoError, CryptoProvider},
    CRYPTO_PROVIDER,
};

#[derive(Clone, Copy)]
enum BlockAlgorithm {
    Aes128,
    Aes192,
    Aes256,
    Aes128Ecb,
    Aes192Ecb,
    Aes256Ecb,
    DesEde3,
}

impl BlockAlgorithm {
    fn parse(algorithm: &str) -> Option<Self> {
        match algorithm.to_ascii_lowercase().as_str() {
            "aes-128-cbc" | "aes128" => Some(Self::Aes128),
            "aes-192-cbc" | "aes192" => Some(Self::Aes192),
            "aes-256-cbc" | "aes256" => Some(Self::Aes256),
            "aes-128-ecb" => Some(Self::Aes128Ecb),
            "aes-192-ecb" => Some(Self::Aes192Ecb),
            "aes-256-ecb" => Some(Self::Aes256Ecb),
            "des-ede3-cbc" => Some(Self::DesEde3),
            _ => None,
        }
    }

    fn block_size(self) -> usize {
        match self {
            Self::Aes128 | Self::Aes192 | Self::Aes256 | Self::Aes128Ecb | Self::Aes192Ecb
            | Self::Aes256Ecb => 16,
            Self::DesEde3 => 8,
        }
    }

    fn key_size(self) -> usize {
        match self {
            Self::Aes128 | Self::Aes128Ecb => 16,
            Self::Aes192 | Self::Aes192Ecb => 24,
            Self::Aes256 | Self::Aes256Ecb => 32,
            Self::DesEde3 => 24,
        }
    }

    fn needs_iv(self) -> bool {
        !matches!(
            self,
            Self::Aes128Ecb | Self::Aes192Ecb | Self::Aes256Ecb
        )
    }

    fn encrypt_block(self, key: &[u8], block: &mut [u8]) {
        match self {
            Self::Aes128 | Self::Aes128Ecb => {
                let mut value = [0; 16];
                value.copy_from_slice(block);
                let mut value = Array::from(value);
                aes::Aes128::new_from_slice(key)
                    .expect("validated key length")
                    .encrypt_block(&mut value);
                block.copy_from_slice(value.as_slice());
            },
            Self::Aes192 | Self::Aes192Ecb => {
                let mut value = [0; 16];
                value.copy_from_slice(block);
                let mut value = Array::from(value);
                aes::Aes192::new_from_slice(key)
                    .expect("validated key length")
                    .encrypt_block(&mut value);
                block.copy_from_slice(value.as_slice());
            },
            Self::Aes256 | Self::Aes256Ecb => {
                let mut value = [0; 16];
                value.copy_from_slice(block);
                let mut value = Array::from(value);
                aes::Aes256::new_from_slice(key)
                    .expect("validated key length")
                    .encrypt_block(&mut value);
                block.copy_from_slice(value.as_slice());
            },
            Self::DesEde3 => {
                let mut value = [0; 8];
                value.copy_from_slice(block);
                let mut value = Array::from(value);
                TdesEde3::new_from_slice(key)
                    .expect("validated key length")
                    .encrypt_block(&mut value);
                block.copy_from_slice(value.as_slice());
            },
        }
    }

    fn decrypt_block(self, key: &[u8], block: &mut [u8]) {
        match self {
            Self::Aes128 | Self::Aes128Ecb => {
                let mut value = [0; 16];
                value.copy_from_slice(block);
                let mut value = Array::from(value);
                aes::Aes128::new_from_slice(key)
                    .expect("validated key length")
                    .decrypt_block(&mut value);
                block.copy_from_slice(value.as_slice());
            },
            Self::Aes192 | Self::Aes192Ecb => {
                let mut value = [0; 16];
                value.copy_from_slice(block);
                let mut value = Array::from(value);
                aes::Aes192::new_from_slice(key)
                    .expect("validated key length")
                    .decrypt_block(&mut value);
                block.copy_from_slice(value.as_slice());
            },
            Self::Aes256 | Self::Aes256Ecb => {
                let mut value = [0; 16];
                value.copy_from_slice(block);
                let mut value = Array::from(value);
                aes::Aes256::new_from_slice(key)
                    .expect("validated key length")
                    .decrypt_block(&mut value);
                block.copy_from_slice(value.as_slice());
            },
            Self::DesEde3 => {
                let mut value = [0; 8];
                value.copy_from_slice(block);
                let mut value = Array::from(value);
                TdesEde3::new_from_slice(key)
                    .expect("validated key length")
                    .decrypt_block(&mut value);
                block.copy_from_slice(value.as_slice());
            },
        }
    }
}

#[derive(Trace, JsLifetime)]
#[rquickjs::class]
pub struct Cipher {
    #[qjs(skip_trace)]
    algorithm: BlockAlgorithm,
    #[qjs(skip_trace)]
    key: Vec<u8>,
    #[qjs(skip_trace)]
    iv: [u8; 16],
    #[qjs(skip_trace)]
    pending: Vec<u8>,
    decrypt: bool,
    auto_padding: bool,
    finished: bool,
}

impl Cipher {
    fn new<'js>(
        ctx: Ctx<'js>,
        algorithm: String,
        key: ObjectBytes<'js>,
        _iv: Value<'js>,
        decrypt: bool,
    ) -> Result<Self> {
        let algorithm = BlockAlgorithm::parse(&algorithm)
            .ok_or_else(|| rquickjs::Exception::throw_message(&ctx, "Unsupported cipher"))?;
        let key = key.as_bytes(&ctx)?.to_vec();
        if key.len() != algorithm.key_size() {
            return Err(DOMException::operation_error(
                &ctx,
                "Invalid key length",
            ));
        }

        Ok(Self {
            algorithm,
            key,
            iv: [0; 16],
            pending: Vec::new(),
            decrypt,
            auto_padding: true,
            finished: false,
        })
    }

    fn process(&mut self, data: &[u8]) -> Vec<u8> {
        let block_size = self.algorithm.block_size();
        let mut output = Vec::with_capacity(data.len());
        let mut previous = self.iv;
        for chunk in data.chunks_exact(block_size) {
            let mut block = chunk.to_vec();
            if !self.decrypt {
                if self.algorithm.needs_iv() {
                    for (value, xor) in block.iter_mut().zip(previous.iter()) {
                        *value ^= *xor;
                    }
                }
                self.algorithm.encrypt_block(&self.key, &mut block);
                previous[..block_size].copy_from_slice(&block);
            } else {
                self.algorithm.decrypt_block(&self.key, &mut block);
                if self.algorithm.needs_iv() {
                    for (value, xor) in block.iter_mut().zip(previous.iter()) {
                        *value ^= *xor;
                    }
                }
                previous[..block_size].copy_from_slice(chunk);
            }
            output.extend_from_slice(&block);
        }
        self.iv = previous;
        output
    }
}

#[rquickjs::methods]
impl Cipher {
    #[qjs(rename = "update")]
    fn update<'js>(
        this: This<Class<'js, Self>>,
        ctx: Ctx<'js>,
        data: Value<'js>,
        input_encoding: Opt<String>,
        output_encoding: Opt<String>,
    ) -> Result<Value<'js>> {
        let input_encoding = input_encoding.0;
        let data = read_input(&ctx, data, input_encoding.as_deref())?;
        let mut cipher = this.0.borrow_mut();
        cipher.ensure_active(&ctx)?;
        cipher.pending.extend_from_slice(&data);
        let block_size = cipher.algorithm.block_size();
        let available = if cipher.auto_padding {
            cipher.pending.len().saturating_sub(block_size) / block_size * block_size
        } else {
            cipher.pending.len() / block_size * block_size
        };
        let process = cipher.pending.drain(..available).collect::<Vec<_>>();
        let output = cipher.process(&process);
        return_bytes(&ctx, output, output_encoding.0.as_deref())
    }

    #[qjs(rename = "final")]
    fn final_method<'js>(
        this: This<Class<'js, Self>>,
        ctx: Ctx<'js>,
        output_encoding: Opt<String>,
    ) -> Result<Value<'js>> {
        let mut cipher = this.0.borrow_mut();
        cipher.ensure_active(&ctx)?;
        cipher.finished = true;
        let block_size = cipher.algorithm.block_size();
        let mut output = Vec::new();

        if cipher.decrypt {
            if !cipher.pending.len().is_multiple_of(block_size) {
                return Err(DOMException::operation_error(&ctx, "Invalid final ciphertext length"));
            }
            let pending = std::mem::take(&mut cipher.pending);
            output.extend(cipher.process(&pending));
            if cipher.auto_padding {
                let padding = unpad(&ctx, &mut output, block_size)?;
                output.truncate(output.len() - padding);
            }
        } else if cipher.auto_padding {
            let padding = block_size - cipher.pending.len() % block_size;
            let pending_len = cipher.pending.len();
            cipher.pending.resize(pending_len + padding, padding as u8);
            let pending = std::mem::take(&mut cipher.pending);
            output.extend(cipher.process(&pending));
        } else if !cipher.pending.is_empty() {
            return Err(DOMException::operation_error(&ctx, "Invalid final input length"));
        }

        return_bytes(&ctx, output, output_encoding.0.as_deref())
    }

    #[qjs(rename = "setAutoPadding")]
    fn set_auto_padding<'js>(
        this: This<Class<'js, Self>>,
        ctx: Ctx<'js>,
        auto_padding: Opt<Value<'js>>,
    ) -> Result<Class<'js, Self>> {
        let mut cipher = this.0.borrow_mut();
        cipher.ensure_active(&ctx)?;
        cipher.auto_padding = match auto_padding.0 {
            None => true,
            Some(value) if value.is_undefined() || value.is_null() => true,
            Some(value) => value
                .as_bool()
                .ok_or_else(|| rquickjs::Exception::throw_type(&ctx, "Expected a boolean"))?,
        };
        drop(cipher);
        Ok(this.0)
    }
}

impl Cipher {
    fn ensure_active(&self, ctx: &Ctx<'_>) -> Result<()> {
        if self.finished {
            Err(rquickjs::Exception::throw_message(ctx, "Cipher already finalized"))
        } else {
            Ok(())
        }
    }
}

fn read_input<'js>(ctx: &Ctx<'js>, data: Value<'js>, encoding: Option<&str>) -> Result<Vec<u8>> {
    if let Some(text) = data.as_string() {
        let text = text
            .to_string()
            .or_throw_type(ctx, "Cannot convert value to string")?;
        return match encoding.unwrap_or("utf8") {
            "hex" => bytes_from_hex(text.as_bytes()).or_throw_type(ctx, "Invalid hexadecimal input"),
            "base64" => bytes_from_b64(text.as_bytes()).or_throw_type(ctx, "Invalid base64 input"),
            "utf8" | "utf-8" | "buffer" => Ok(text.into_bytes()),
            _ => Err(rquickjs::Exception::throw_type(ctx, "Unsupported input encoding")),
        };
    }
    ObjectBytes::from(ctx, &data)?.as_bytes(ctx).map(<[u8]>::to_vec)
}

fn return_bytes<'js>(
    ctx: &Ctx<'js>,
    bytes: Vec<u8>,
    encoding: Option<&str>,
) -> Result<Value<'js>> {
    match encoding {
        None | Some("buffer") => Buffer(bytes).into_js(ctx),
        Some(encoding) => encoded_bytes(ctx, &bytes, encoding)?
            .ok_or_else(|| rquickjs::Exception::throw_type(ctx, "Unsupported output encoding")),
    }
}

fn unpad(ctx: &Ctx<'_>, output: &mut [u8], block_size: usize) -> Result<usize> {
    let Some(&last) = output.last() else {
        return Err(DOMException::operation_error(ctx, "Invalid padding"));
    };
    let padding = last as usize;
    if padding == 0 || padding > block_size || padding > output.len() {
        return Err(DOMException::operation_error(ctx, "Invalid padding"));
    }
    if !output[output.len() - padding..].iter().all(|&byte| byte == last) {
        return Err(DOMException::operation_error(ctx, "Invalid padding"));
    }
    Ok(padding)
}

pub fn create_cipheriv<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: ObjectBytes<'js>,
    iv: Value<'js>,
    _options: Opt<Value<'js>>,
) -> Result<Cipher> {
    create_cipher(ctx, algorithm, key, iv, false)
}

pub fn create_decipheriv<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: ObjectBytes<'js>,
    iv: Value<'js>,
    _options: Opt<Value<'js>>,
) -> Result<Cipher> {
    create_cipher(ctx, algorithm, key, iv, true)
}

fn create_cipher<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: ObjectBytes<'js>,
    iv: Value<'js>,
    decrypt: bool,
) -> Result<Cipher> {
    let mut cipher = Cipher::new(ctx.clone(), algorithm, key, iv.clone(), decrypt)?;
    if !cipher.algorithm.needs_iv() {
        if !iv.is_null() && !iv.is_undefined() {
            return Err(rquickjs::Exception::throw_type(&ctx, "ECB does not use an IV"));
        }
    } else {
        let iv = read_input(&ctx, iv, None)?;
        if iv.len() != cipher.algorithm.block_size() {
            return Err(DOMException::operation_error(&ctx, "Invalid IV length"));
        }
        cipher.iv[..iv.len()].copy_from_slice(&iv);
    }
    Ok(cipher)
}

fn key_bytes<'js>(ctx: &Ctx<'js>, key: Value<'js>) -> Result<Vec<u8>> {
    if let Some(key) = key.as_object() {
        let value: Value<'js> = key.get("key").or_throw(ctx)?;
        if !value.is_undefined() && !value.is_null() {
            return read_input(ctx, value, None);
        }
    }
    read_input(ctx, key, None)
}

fn option<'js>(ctx: &Ctx<'js>, options: &Value<'js>, name: &str) -> Result<Option<Value<'js>>> {
    let Some(object) = options.as_object() else {
        return Ok(None);
    };
    let value: Value<'js> = object.get(name).or_throw(ctx)?;
    Ok((!value.is_undefined() && !value.is_null()).then_some(value))
}

fn rsa_options<'js>(
    ctx: &Ctx<'js>,
    options: &Value<'js>,
) -> Result<(i32, String, Vec<u8>)> {
    if options.as_object().is_none() {
        return Err(rquickjs::Exception::throw_type(ctx, "RSA options must be an object"));
    }
    let padding = match option(ctx, options, "padding")? {
        None => 4,
        Some(value) => value
            .as_int()
            .ok_or_else(|| rquickjs::Exception::throw_type(ctx, "Invalid RSA padding"))?,
    };
    let oaep_hash = match option(ctx, options, "oaepHash")? {
        Some(value) => value
            .as_string()
            .and_then(|value| value.to_string().ok())
            .ok_or_else(|| rquickjs::Exception::throw_type(ctx, "Invalid oaepHash"))?,
        None => "sha1".into(),
    };
    let label = match option(ctx, options, "oaepLabel")? {
        Some(value) => read_input(ctx, value, None)?,
        None => Vec::new(),
    };
    Ok((padding, oaep_hash, label))
}

fn oaep_encrypt<D>(
    key: &RsaPublicKey,
    data: &[u8],
    label: Vec<u8>,
) -> std::result::Result<Vec<u8>, rsa::Error>
where
    D: Digest + rsa::sha2::digest::FixedOutputReset,
{
    key.encrypt(&mut rand::rng(), Oaep::<D>::new_with_label(label), data)
}

fn oaep_decrypt<D>(
    key: &RsaPrivateKey,
    data: &[u8],
    label: Vec<u8>,
) -> std::result::Result<Vec<u8>, rsa::Error>
where
    D: Digest + rsa::sha2::digest::FixedOutputReset,
{
    key.decrypt_blinded(&mut rand::rng(), Oaep::<D>::new_with_label(label), data)
}

fn encrypt_oaep(
    ctx: &Ctx<'_>,
    key: &RsaPublicKey,
    data: &[u8],
    hash: &str,
    label: Vec<u8>,
) -> Result<Vec<u8>> {
    let result = match hash.to_ascii_uppercase().replace('-', "").as_str() {
        "MD5" => oaep_encrypt::<md5::Md5>(key, data, label),
        "SHA1" => oaep_encrypt::<Sha1>(key, data, label),
        "SHA256" => oaep_encrypt::<Sha256>(key, data, label),
        "SHA384" => oaep_encrypt::<Sha384>(key, data, label),
        "SHA512" => oaep_encrypt::<Sha512>(key, data, label),
        _ => return Err(rquickjs::Exception::throw_message(ctx, "Unsupported OAEP hash")),
    };
    result.map_err(|_| DOMException::operation_error(ctx, "RSA encryption failed"))
}

fn decrypt_oaep(
    ctx: &Ctx<'_>,
    key: &RsaPrivateKey,
    data: &[u8],
    hash: &str,
    label: Vec<u8>,
) -> Result<Vec<u8>> {
    let result = match hash.to_ascii_uppercase().replace('-', "").as_str() {
        "MD5" => oaep_decrypt::<md5::Md5>(key, data, label),
        "SHA1" => oaep_decrypt::<Sha1>(key, data, label),
        "SHA256" => oaep_decrypt::<Sha256>(key, data, label),
        "SHA384" => oaep_decrypt::<Sha384>(key, data, label),
        "SHA512" => oaep_decrypt::<Sha512>(key, data, label),
        _ => return Err(rquickjs::Exception::throw_message(ctx, "Unsupported OAEP hash")),
    };
    result.map_err(|_| DOMException::operation_error(ctx, "RSA decryption failed"))
}

fn public_key<'js>(ctx: &Ctx<'js>, data: &[u8]) -> Result<RsaPublicKey> {
    let invalid = || DOMException::operation_error(ctx, "Invalid RSA public key");
    let parsed = if data.starts_with(b"-----BEGIN") {
        let text = std::str::from_utf8(data).map_err(|_| invalid())?;
        if text.contains("RSA PUBLIC KEY") {
            <RsaPublicKey as DecodeRsaPublicKey>::from_pkcs1_pem(text).map_err(|_| invalid())
        } else {
            <RsaPublicKey as DecodePublicKey>::from_public_key_pem(text).map_err(|_| invalid())
        }
    } else {
        <RsaPublicKey as DecodePublicKey>::from_public_key_der(data)
            .or_else(|_| <RsaPublicKey as DecodeRsaPublicKey>::from_pkcs1_der(data))
            .map_err(|_| invalid())
    };
    parsed.or_else(|_| private_key(ctx, data).map(|key| key.to_public_key()))
}

fn private_key<'js>(ctx: &Ctx<'js>, data: &[u8]) -> Result<RsaPrivateKey> {
    let invalid = || DOMException::operation_error(ctx, "Invalid RSA private key");
    if data.starts_with(b"-----BEGIN") {
        let text = std::str::from_utf8(data).map_err(|_| invalid())?;
        if text.contains("RSA PRIVATE KEY") {
            <RsaPrivateKey as DecodeRsaPrivateKey>::from_pkcs1_pem(text).map_err(|_| invalid())
        } else {
            <RsaPrivateKey as DecodePrivateKey>::from_pkcs8_pem(text).map_err(|_| invalid())
        }
    } else {
        <RsaPrivateKey as DecodePrivateKey>::from_pkcs8_der(data)
            .or_else(|_| <RsaPrivateKey as DecodeRsaPrivateKey>::from_pkcs1_der(data))
            .map_err(|_| invalid())
    }
}

pub fn public_encrypt<'js>(
    ctx: Ctx<'js>,
    options: Value<'js>,
    buffer: ObjectBytes<'js>,
) -> Result<Value<'js>> {
    let key = option(&ctx, &options, "key")?
        .ok_or_else(|| rquickjs::Exception::throw_type(&ctx, "Missing RSA public key"))?;
    let key = public_key(&ctx, &key_bytes(&ctx, key)?)?;
    let data = buffer.as_bytes(&ctx)?;
    let (padding, hash, label) = rsa_options(&ctx, &options)?;
    let encrypted = match padding {
        1 => key
            .encrypt(&mut rand::rng(), Pkcs1v15Encrypt, data)
            .map_err(|_| DOMException::operation_error(&ctx, "RSA encryption failed"))?,
        4 => encrypt_oaep(&ctx, &key, data, &hash, label)?,
        _ => {
            return Err(rquickjs::Exception::throw_message(
                &ctx,
                "Unsupported RSA padding",
            ))
        },
    };
    Buffer(encrypted).into_js(&ctx)
}

pub fn private_decrypt<'js>(
    ctx: Ctx<'js>,
    options: Value<'js>,
    buffer: ObjectBytes<'js>,
) -> Result<Value<'js>> {
    let key = option(&ctx, &options, "key")?
        .ok_or_else(|| rquickjs::Exception::throw_type(&ctx, "Missing RSA private key"))?;
    let key = private_key(&ctx, &key_bytes(&ctx, key)?)?;
    let data = buffer.as_bytes(&ctx)?;
    let (padding, hash, label) = rsa_options(&ctx, &options)?;
    let decrypted = match padding {
        1 => key
            .decrypt_blinded(&mut rand::rng(), Pkcs1v15Encrypt, data)
            .map_err(|_| DOMException::operation_error(&ctx, "RSA decryption failed"))?,
        4 => decrypt_oaep(&ctx, &key, data, &hash, label)?,
        _ => {
            return Err(rquickjs::Exception::throw_message(
                &ctx,
                "Unsupported RSA padding",
            ))
        },
    };
    Buffer(decrypted).into_js(&ctx)
}

pub fn pbkdf2_sync<'js>(
    ctx: Ctx<'js>,
    password: ObjectBytes<'js>,
    salt: ObjectBytes<'js>,
    iterations: u32,
    keylen: usize,
    digest: String,
) -> Result<Value<'js>> {
    if iterations == 0 || keylen == 0 {
        return Err(DOMException::operation_error(&ctx, "Invalid PBKDF2 parameters"));
    }
    let digest = HashAlgorithm::try_from(digest.as_str()).or_throw_type(&ctx, digest.as_str())?;
    let password = password.as_bytes(&ctx)?;
    let salt = salt.as_bytes(&ctx)?;
    let bytes = CRYPTO_PROVIDER
        .pbkdf2_derive_key(password, salt, iterations, keylen, digest)
        .map_err(|error| match error {
            CryptoError::UnsupportedAlgorithm => {
                rquickjs::Exception::throw_message(&ctx, "Unsupported PBKDF2 digest")
            },
            _ => DOMException::operation_error(&ctx, "PBKDF2 derivation failed"),
        })?;
    Buffer(bytes).into_js(&ctx)
}

pub fn crypto_constants<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let constants = Object::new(ctx)?;
    constants.set("RSA_NO_PADDING", 3)?;
    constants.set("RSA_PKCS1_PADDING", 1)?;
    constants.set("RSA_PKCS1_OAEP_PADDING", 4)?;
    Ok(constants)
}
