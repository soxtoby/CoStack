const VERSION = 1;

export type SecretEnvelope = {
    ciphertext: Uint8Array;
    nonce: Uint8Array;
    version: number;
};

export class SecretVault {
    private constructor(private readonly key: CryptoKey) {}

    static async fromBase64(value = process.env.ACCOUNT_SECRET_KEY) {
        if (!value)
            throw new Error("ACCOUNT_SECRET_KEY is required");
        let decoded: string;
        try {
            decoded = atob(value);
        } catch {
            throw new Error(
                "ACCOUNT_SECRET_KEY must be 32 random bytes encoded as base64; see README for how to generate one"
            );
        }
        const bytes = Uint8Array.from(decoded, character => character.charCodeAt(0));
        if (bytes.byteLength !== 32)
            throw new Error("ACCOUNT_SECRET_KEY must encode exactly 32 bytes");
        return new SecretVault(
            await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
                "encrypt",
                "decrypt"
            ])
        );
    }

    async seal(secret: Record<string, string>): Promise<SecretEnvelope> {
        const nonce = crypto.getRandomValues(new Uint8Array(12));
        const plaintext = new TextEncoder().encode(JSON.stringify(secret));
        const ciphertext = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv: nonce },
            this.key,
            plaintext
        );
        return { ciphertext: new Uint8Array(ciphertext), nonce, version: VERSION };
    }

    async open(envelope: SecretEnvelope): Promise<Record<string, string>> {
        if (envelope.version !== VERSION)
            throw new Error("Unknown secret format");
        const plaintext = await crypto.subtle.decrypt(
            {
                name: "AES-GCM",
                iv: envelope.nonce.buffer.slice(
                    envelope.nonce.byteOffset,
                    envelope.nonce.byteOffset + envelope.nonce.byteLength
                ) as ArrayBuffer
            },
            this.key,
            envelope.ciphertext.buffer.slice(
                envelope.ciphertext.byteOffset,
                envelope.ciphertext.byteOffset + envelope.ciphertext.byteLength
            ) as ArrayBuffer
        );
        return JSON.parse(new TextDecoder().decode(plaintext)) as Record<
            string,
            string
        >;
    }
}

/** Reads whichever sealed column set a row carries: Account secrets or a Connection OAuth client. */
export function envelopeFrom(row: Record<string, unknown>): SecretEnvelope {
    const prefix = row.oauth_client_ciphertext
        ? "oauth_client_"
        : row.secret_ciphertext
        ? "secret_"
        : "";
    return {
        ciphertext: new Uint8Array(row[`${prefix}ciphertext`] as Uint8Array),
        nonce: new Uint8Array(row[`${prefix}nonce`] as Uint8Array),
        version: row[`${prefix}format_version`] as number
    };
}

export function toStrings(
    value: Record<string, unknown>
): Record<string, string> {
    return Object.fromEntries(
        Object.entries(value)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)])
    );
}
