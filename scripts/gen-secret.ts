// Génère un secret HMAC (32 octets, hexadécimal) pour WRB_SECRET_<ENV>.
import { randomBytes } from 'node:crypto';

console.log(randomBytes(32).toString('hex'));
