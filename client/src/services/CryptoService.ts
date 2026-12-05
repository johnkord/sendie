export class CryptoService {
  generateFileId(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  }
}
export const cryptoService = new CryptoService();
