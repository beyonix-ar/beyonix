const letterAliases: Record<string, string> = {
  "0": "o",
  "1": "i",
  "!": "i",
  "|": "i",
  "3": "e",
  "4": "a",
  "@": "a",
  "5": "s",
  "$": "s",
  "7": "t",
  "+": "t",
  "8": "b",
  "9": "g",
}

const blockedRoots = [
  "anal",
  "ano",
  "ass",
  "bitch",
  "bolud",
  "chot",
  "concha",
  "culo",
  "dick",
  "forr",
  "fuck",
  "gil",
  "idiot",
  "mierda",
  "ort",
  "pajer",
  "pelotud",
  "pene",
  "poronga",
  "pussy",
  "put",
  "verga",
  "vagina",
  "vagin",
  "vag1n",
  "v4gin",
  "v4g1n",
  "whore",
]

export function normalizeText(value: string) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
}

function normalizeForModeration(value: string) {
  return normalizeText(value)
    .replace(/[014@!|35$7+89]/g, (char) => letterAliases[char] ?? char)
    .replace(/[^a-z]/g, "")
}

// El usuario es un identificador privado de acceso (lo ven el cliente y el
// admin; las reseñas nunca lo muestran, ver lib/reviews/public-name.ts), así
// que no pasa por la moderación de contenido: igual que nombre, email y
// domicilio, suele derivarse del nombre real ("mariano.ortiz") y la búsqueda
// de raíces por substring rechazaba identidades legítimas.
//
// Límites 5-18: el 18 lo comparte lib/auth/forgot-password-identifier.ts para
// clasificar "email o usuario" en la recuperación; las cuentas existentes ya
// cumplen esta política, así que no se cambia en este hotfix.
export const USERNAME_MIN_LENGTH = 5
export const USERNAME_MAX_LENGTH = 18
export const USERNAME_EXAMPLE = "juan.pablo"

// Caracteres invisibles que suelen llegar al pegar (espacio de ancho cero,
// BOM, marcas de dirección) o controles: no se ven, así que el mensaje debe
// decirlo explícitamente en vez de "caracter no permitido".
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}\u2028\u2029]/u

/**
 * Error por el TIPO de caracteres (espacios, "@", invisibles, símbolos): se
 * puede mostrar mientras se escribe. El largo se informa al salir del campo o
 * al enviar, para no marcar como error un usuario a medio escribir.
 */
export function getUsernameCharacterError(username: string) {
  const cleanUsername = username.trim()
  if (!cleanUsername) return ""

  if (INVISIBLE_CHARACTERS.test(cleanUsername)) {
    return "El nombre de usuario tiene caracteres invisibles (suele pasar al pegarlo). Borralo y escribilo de nuevo."
  }

  if (/\s/u.test(cleanUsername)) {
    return `El nombre de usuario no puede contener espacios. Podés usar un punto: ${USERNAME_EXAMPLE}`
  }

  if (cleanUsername.includes("@")) {
    return `El nombre de usuario no puede ser un email ni contener @. Ejemplo: ${USERNAME_EXAMPLE}`
  }

  const invalid = [...cleanUsername].find((char) => !/^[\p{L}\p{M}0-9._-]$/u.test(char))
  if (invalid) {
    return `El nombre de usuario no admite «${invalid}». Usá letras, números, punto (.), guion (-) o guion bajo (_).`
  }

  return ""
}

export function validateUsername(username: string) {
  const cleanUsername = username.trim()

  if (!cleanUsername) {
    return "Ingresá un nombre de usuario."
  }

  const characterError = getUsernameCharacterError(cleanUsername)
  if (characterError) return characterError

  // `.length`, igual que forgot-password-identifier.ts: misma medida en ambos lados.
  const length = cleanUsername.length

  if (length < USERNAME_MIN_LENGTH) {
    return `El nombre de usuario debe tener al menos ${USERNAME_MIN_LENGTH} caracteres.`
  }

  if (length > USERNAME_MAX_LENGTH) {
    return `El nombre de usuario no puede superar los ${USERNAME_MAX_LENGTH} caracteres (tiene ${length}).`
  }

  return ""
}

// Texto libre con varias palabras: buscar las raíces sobre el texto compactado
// bloquea palabras comunes ("transporte" contiene "ort", "hermano"/"año"
// contienen "ano", "computadora" contiene "put"). Por eso se evalúa por
// palabra: las raíces cortas solo al inicio de la palabra y las ambiguas como
// palabra completa. Las raíces largas se siguen buscando también en el texto
// compactado para detectar insultos separados con espacios o símbolos.
const PUBLIC_TEXT_WORD_SEPARATOR = /[\s,.;:?¿¡"'()[\]{}\-_/\\]+/
const exactWordRoots = new Set(["ano", "anal", "ass"])
const SHORT_ROOT_MAX_LENGTH = 4
const COMPACT_ROOT_MIN_LENGTH = 6

function getPublicTextWords(value: string) {
  const tokens = value
    .toLowerCase()
    .replace(/ñ/g, "ny")
    .split(PUBLIC_TEXT_WORD_SEPARATOR)
    .map(normalizeForModeration)
    .filter(Boolean)
  const words: string[] = []
  let spelledOut = ""

  for (const token of tokens) {
    if (token.length === 1) {
      spelledOut += token
      continue
    }
    if (spelledOut) words.push(spelledOut)
    spelledOut = ""
    words.push(token)
  }
  if (spelledOut) words.push(spelledOut)

  return words
}

function isBlockedPublicWord(word: string) {
  return blockedRoots.some((root) => {
    if (exactWordRoots.has(root)) return word === root || word === `${root}s`
    if (root.length <= SHORT_ROOT_MAX_LENGTH) return word.startsWith(root)
    return word.includes(root)
  })
}

function hasBlockedPublicText(value: string) {
  const compact = normalizeForModeration(value.toLowerCase().replace(/ñ/g, "ny"))

  return (
    blockedRoots.some(
      (root) => root.length >= COMPACT_ROOT_MIN_LENGTH && compact.includes(root),
    ) || getPublicTextWords(value).some(isBlockedPublicWord)
  )
}

export function validatePublicText(value: string) {
  if (hasBlockedPublicText(value)) {
    return "El texto contiene palabras no permitidas."
  }

  return ""
}
