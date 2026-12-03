'use strict';

const { refusedTokenHint } = require('./core-relay');

// The few user-facing strings the SERVER authors (the model otherwise answers in
// the user's own language). Localized to the request `language` — the integration
// forwards the HA conversation language, e.g. "uk" / "en" / "pl-PL". An absent or
// unsupported language falls back to English. The English degrade wording keeps
// "couldn't finish" / "try again" — callers and tests key off it.
const DEGRADE_TEXT = {
  en: "Sorry — I couldn't finish that response. Please try again.",
  uk: 'Вибач — не вдалося завершити відповідь. Спробуй ще раз.',
  pl: 'Przepraszam — nie udało się dokończyć odpowiedzi. Spróbuj ponownie.',
  de: 'Entschuldigung — ich konnte diese Antwort nicht abschließen. Bitte versuche es noch einmal.',
  fr: "Désolé — je n'ai pas pu terminer cette réponse. Réessaie, s'il te plaît.",
  es: 'Lo siento — no pude terminar esa respuesta. Inténtalo de nuevo, por favor.',
  it: 'Scusa — non sono riuscito a completare la risposta. Riprova, per favore.',
  pt: 'Desculpa — não consegui terminar essa resposta. Tenta novamente, por favor.',
  nl: 'Sorry — ik kon dat antwoord niet afmaken. Probeer het opnieuw.',
  hu: 'Sajnálom — nem tudtam befejezni ezt a választ. Kérlek, próbáld újra.',
};
// Derived from the notice table so the supported set can never drift from the
// strings: adding a language = adding it to DEGRADE_TEXT + budgetNotice only.
const SUPPORTED_LANGS = new Set(Object.keys(DEGRADE_TEXT));
function langOf(raw) {
  const code = String(raw || '').slice(0, 2).toLowerCase();
  return SUPPORTED_LANGS.has(code) ? code : 'en';
}
const budgetNotice = (lang, limit, agentName) => ({
  en: `I've reached today's ${agentName} usage budget ($${limit}), so I'm paused until tomorrow. You can raise "Chat daily budget (USD)" in the add-on options.`,
  uk: `Досягнуто денного бюджету ${agentName} ($${limit}) — я на паузі до завтра. Збільшити його можна в опції додатка «Chat daily budget (USD)».`,
  pl: `Osiągnięto dzienny budżet ${agentName} ($${limit}) — jestem wstrzymany do jutra. Możesz go zwiększyć w opcji dodatku „Chat daily budget (USD)”.`,
  de: `Ich habe das heutige ${agentName}-Nutzungsbudget ($${limit}) erreicht und pausiere bis morgen. Du kannst „Chat daily budget (USD)" in den Add-on-Optionen erhöhen.`,
  fr: `J'ai atteint le budget d'utilisation ${agentName} d'aujourd'hui ($${limit}), je suis donc en pause jusqu'à demain. Tu peux augmenter « Chat daily budget (USD) » dans les options du module.`,
  es: `He alcanzado el presupuesto de uso de ${agentName} de hoy ($${limit}), así que estoy en pausa hasta mañana. Puedes aumentar "Chat daily budget (USD)" en las opciones del add-on.`,
  it: `Ho raggiunto il budget d'uso di ${agentName} di oggi ($${limit}), quindi sono in pausa fino a domani. Puoi aumentare "Chat daily budget (USD)" nelle opzioni dell'add-on.`,
  pt: `Atingi o orçamento de uso do ${agentName} de hoje ($${limit}), por isso estou pausado até amanhã. Podes aumentar "Chat daily budget (USD)" nas opções do add-on.`,
  nl: `Ik heb het ${agentName}-gebruiksbudget van vandaag ($${limit}) bereikt en pauzeer tot morgen. Je kunt "Chat daily budget (USD)" in de add-on-opties verhogen.`,
  hu: `Elértem a mai ${agentName} használati keretet ($${limit}), ezért holnapig szünetelek. A „Chat daily budget (USD)” értéket a bővítmény beállításaiban növelheted.`,
}[lang]);

// What a read says when Home Assistant refused the add-on's token during it. The
// English is core-relay's own wording (the line the log carries), so the log and
// the chat name the same two causes and the same two fixes.
const tokenRefusedNotice = (lang, status) => ({
  en: `Home Assistant ${refusedTokenHint(status)}.`,
  uk: `Home Assistant відхилив токен додатка (${status}) — перевір токен у конфігурації додатка і чи його користувач є адміністратором, якщо сервер Model Context Protocol цього вимагає.`,
  pl: `Home Assistant odrzucił token dodatku (${status}) — sprawdź token w konfiguracji dodatku oraz czy jego użytkownik jest administratorem, jeśli Model Context Protocol Server tego wymaga.`,
  de: `Home Assistant hat das Token des Add-ons abgelehnt (${status}) — prüfe das Token in der Add-on-Konfiguration und ob sein Benutzer Administrator ist, falls der Model Context Protocol Server das verlangt.`,
  fr: `Home Assistant a refusé le jeton du module (${status}) — vérifie le jeton dans la configuration du module, et que son utilisateur est administrateur si le serveur Model Context Protocol l'exige.`,
  es: `Home Assistant rechazó el token del add-on (${status}) — revisa el token en la configuración del add-on y que su usuario sea administrador si el servidor Model Context Protocol lo exige.`,
  it: `Home Assistant ha rifiutato il token dell'add-on (${status}) — controlla il token nella configurazione dell'add-on e che il suo utente sia amministratore se il server Model Context Protocol lo richiede.`,
  pt: `O Home Assistant recusou o token do add-on (${status}) — verifica o token na configuração do add-on e se o seu utilizador é administrador, caso o servidor Model Context Protocol o exija.`,
  nl: `Home Assistant heeft het token van de add-on geweigerd (${status}) — controleer het token in de add-on-configuratie en of de gebruiker beheerder is, als de Model Context Protocol Server dat vereist.`,
  hu: `A Home Assistant elutasította a bővítmény tokenjét (${status}) — ellenőrizd a tokent a bővítmény beállításaiban, és hogy a felhasználója rendszergazda-e, ha a Model Context Protocol Server ezt megköveteli.`,
}[lang] || tokenRefusedNotice('en', status));

// What a read says when the add-on refused Home Assistant's certificate during it
// (core-trust.js): nothing was sent, and the two ways to trust it, after checking
// it, are the ones the add-on's notification gives with the fingerprint.
const certificateRefusedNotice = (lang) => ({
  en: "The add-on refused Home Assistant's certificate, so nothing was sent to Home Assistant — first check that the certificate is yours (the add-on's notification shows its fingerprint), then keep it under /ssl or pin it with the add-on option core_certificate_sha256.",
  uk: 'Додаток відхилив сертифікат Home Assistant, тож до Home Assistant нічого не надіслано — спершу перевір, що це твій сертифікат (його відбиток є у сповіщенні додатка), потім поклади його в /ssl або закріпи опцією додатка core_certificate_sha256.',
  pl: 'Dodatek odrzucił certyfikat Home Assistant, więc nic nie zostało wysłane do Home Assistant — najpierw sprawdź, czy to twój certyfikat (jego odcisk jest w powiadomieniu dodatku), potem umieść go w /ssl albo przypnij opcją dodatku core_certificate_sha256.',
  de: 'Das Add-on hat das Zertifikat von Home Assistant abgelehnt, daher wurde nichts an Home Assistant gesendet — prüfe zuerst, ob es dein Zertifikat ist (die Benachrichtigung des Add-ons zeigt seinen Fingerabdruck), lege es dann unter /ssl ab oder pinne es mit der Add-on-Option core_certificate_sha256.',
  fr: "Le module a refusé le certificat de Home Assistant, donc rien n'a été envoyé à Home Assistant — vérifie d'abord que c'est ton certificat (la notification du module montre son empreinte), puis place-le sous /ssl ou épingle-le avec l'option du module core_certificate_sha256.",
  es: 'El add-on rechazó el certificado de Home Assistant, así que no se envió nada a Home Assistant — primero comprueba que es tu certificado (la notificación del add-on muestra su huella), luego guárdalo en /ssl o fíjalo con la opción del add-on core_certificate_sha256.',
  it: "L'add-on ha rifiutato il certificato di Home Assistant, quindi non è stato inviato nulla a Home Assistant — prima verifica che sia il tuo certificato (la notifica dell'add-on ne mostra l'impronta), poi mettilo in /ssl o fissalo con l'opzione dell'add-on core_certificate_sha256.",
  pt: 'O add-on recusou o certificado do Home Assistant, por isso nada foi enviado ao Home Assistant — verifica primeiro se é o teu certificado (a notificação do add-on mostra a sua impressão digital), depois guarda-o em /ssl ou fixa-o com a opção do add-on core_certificate_sha256.',
  nl: 'De add-on heeft het certificaat van Home Assistant geweigerd, dus er is niets naar Home Assistant verzonden — controleer eerst of het jouw certificaat is (de melding van de add-on toont de vingerafdruk), bewaar het daarna onder /ssl of pin het met de add-on-optie core_certificate_sha256.',
  hu: 'A bővítmény elutasította a Home Assistant tanúsítványát, ezért semmi sem lett elküldve a Home Assistantnak — először ellenőrizd, hogy a te tanúsítványod-e (a bővítmény értesítése mutatja az ujjlenyomatát), majd tedd a /ssl alá, vagy rögzítsd a bővítmény core_certificate_sha256 beállításával.',
}[lang] || certificateRefusedNotice('en'));

/** The text of a read ended by a refusal a person has to fix (core-relay.js upstreamRefusal). */
const refusalNotice = (lang, refusal) => (refusal.reason === 'ha-token-refused'
  ? tokenRefusedNotice(lang, refusal.status)
  : certificateRefusedNotice(lang));

// Why a device the model named did not become a proposal (targets.js), one
// sentence per name. Quoted names are the model's own words for the device.
const TARGET_TEXT = {
  en: {
    unknown: (n) => `I couldn't find a device called “${n}” among the devices Home Assistant shares with me.`,
    ambiguous: (n, c) => `“${n}” matches more than one device${c ? ` (${c})` : ''} — which one do you mean?`,
    unpinned: (n, c) => `I couldn't tell which device “${n}” is${c ? ` (${c})` : ''} — please use its full name.`,
    unavailable: () => "I couldn't look the devices up in Home Assistant, so I haven't prepared anything. Please try again.",
    too_large: () => "Home Assistant's answer about the devices is too large for me to read, so I haven't prepared anything.",
  },
  uk: {
    unknown: (n) => `Не знайшов пристрою «${n}» серед тих, що Home Assistant мені відкриває.`,
    ambiguous: (n, c) => `«${n}» відповідає кільком пристроям${c ? ` (${c})` : ''} — який саме?`,
    unpinned: (n, c) => `Не вдалося визначити, який саме пристрій «${n}»${c ? ` (${c})` : ''}, — назви його повним іменем.`,
    unavailable: () => 'Не вдалося знайти пристрої в Home Assistant, тож я нічого не підготував. Спробуй ще раз.',
    too_large: () => 'Відповідь Home Assistant про пристрої завелика, щоб я міг її прочитати, тож я нічого не підготував.',
  },
  pl: {
    unknown: (n) => `Nie znalazłem urządzenia „${n}” wśród urządzeń udostępnionych mi przez Home Assistant.`,
    ambiguous: (n, c) => `„${n}” pasuje do więcej niż jednego urządzenia${c ? ` (${c})` : ''} — o które chodzi?`,
    unpinned: (n, c) => `Nie wiem, które to urządzenie „${n}”${c ? ` (${c})` : ''} — użyj jego pełnej nazwy.`,
    unavailable: () => 'Nie udało się wyszukać urządzeń w Home Assistant, więc niczego nie przygotowałem. Spróbuj ponownie.',
    too_large: () => 'Odpowiedź Home Assistant o urządzeniach jest zbyt duża, żebym mógł ją odczytać, więc niczego nie przygotowałem.',
  },
  de: {
    unknown: (n) => `Ich habe kein Gerät namens „${n}“ unter den Geräten gefunden, die Home Assistant mir freigibt.`,
    ambiguous: (n, c) => `„${n}“ passt zu mehr als einem Gerät${c ? ` (${c})` : ''} — welches meinst du?`,
    unpinned: (n, c) => `Ich konnte nicht erkennen, welches Gerät „${n}“ ist${c ? ` (${c})` : ''} — bitte nenne seinen vollen Namen.`,
    unavailable: () => 'Ich konnte die Geräte in Home Assistant nicht nachschlagen und habe daher nichts vorbereitet. Bitte versuche es noch einmal.',
    too_large: () => 'Die Antwort von Home Assistant zu den Geräten ist zu groß, als dass ich sie lesen könnte, daher habe ich nichts vorbereitet.',
  },
  fr: {
    unknown: (n) => `Je n'ai trouvé aucun appareil nommé « ${n} » parmi ceux que Home Assistant me partage.`,
    ambiguous: (n, c) => `« ${n} » correspond à plusieurs appareils${c ? ` (${c})` : ''} — lequel veux-tu dire ?`,
    unpinned: (n, c) => `Je n'ai pas pu déterminer quel appareil est « ${n} »${c ? ` (${c})` : ''} — utilise son nom complet.`,
    unavailable: () => "Je n'ai pas pu rechercher les appareils dans Home Assistant, je n'ai donc rien préparé. Réessaie, s'il te plaît.",
    too_large: () => "La réponse de Home Assistant sur les appareils est trop volumineuse pour que je la lise, je n'ai donc rien préparé.",
  },
  es: {
    unknown: (n) => `No encontré ningún dispositivo llamado «${n}» entre los que Home Assistant comparte conmigo.`,
    ambiguous: (n, c) => `«${n}» coincide con más de un dispositivo${c ? ` (${c})` : ''} — ¿cuál quieres decir?`,
    unpinned: (n, c) => `No pude saber qué dispositivo es «${n}»${c ? ` (${c})` : ''} — usa su nombre completo.`,
    unavailable: () => 'No pude buscar los dispositivos en Home Assistant, así que no he preparado nada. Inténtalo de nuevo, por favor.',
    too_large: () => 'La respuesta de Home Assistant sobre los dispositivos es demasiado grande para que pueda leerla, así que no he preparado nada.',
  },
  it: {
    unknown: (n) => `Non ho trovato nessun dispositivo chiamato «${n}» tra quelli che Home Assistant condivide con me.`,
    ambiguous: (n, c) => `«${n}» corrisponde a più di un dispositivo${c ? ` (${c})` : ''} — quale intendi?`,
    unpinned: (n, c) => `Non sono riuscito a capire quale dispositivo sia «${n}»${c ? ` (${c})` : ''} — usa il suo nome completo.`,
    unavailable: () => 'Non sono riuscito a cercare i dispositivi in Home Assistant, quindi non ho preparato nulla. Riprova, per favore.',
    too_large: () => 'La risposta di Home Assistant sui dispositivi è troppo grande perché io possa leggerla, quindi non ho preparato nulla.',
  },
  pt: {
    unknown: (n) => `Não encontrei nenhum dispositivo chamado «${n}» entre os que o Home Assistant partilha comigo.`,
    ambiguous: (n, c) => `«${n}» corresponde a mais de um dispositivo${c ? ` (${c})` : ''} — qual queres dizer?`,
    unpinned: (n, c) => `Não consegui perceber que dispositivo é «${n}»${c ? ` (${c})` : ''} — usa o nome completo.`,
    unavailable: () => 'Não consegui procurar os dispositivos no Home Assistant, por isso não preparei nada. Tenta novamente, por favor.',
    too_large: () => 'A resposta do Home Assistant sobre os dispositivos é demasiado grande para eu a ler, por isso não preparei nada.',
  },
  nl: {
    unknown: (n) => `Ik heb geen apparaat met de naam „${n}” gevonden onder de apparaten die Home Assistant met mij deelt.`,
    ambiguous: (n, c) => `„${n}” past bij meer dan één apparaat${c ? ` (${c})` : ''} — welke bedoel je?`,
    unpinned: (n, c) => `Ik kon niet bepalen welk apparaat „${n}” is${c ? ` (${c})` : ''} — gebruik de volledige naam.`,
    unavailable: () => 'Ik kon de apparaten niet opzoeken in Home Assistant, dus ik heb niets voorbereid. Probeer het opnieuw.',
    too_large: () => 'Het antwoord van Home Assistant over de apparaten is te groot om te lezen, dus ik heb niets voorbereid.',
  },
  hu: {
    unknown: (n) => `Nem találtam „${n}” nevű eszközt azok között, amelyeket a Home Assistant megoszt velem.`,
    ambiguous: (n, c) => `„${n}” több eszközre is illik${c ? ` (${c})` : ''} — melyikre gondolsz?`,
    unpinned: (n, c) => `Nem tudtam megállapítani, melyik eszköz „${n}”${c ? ` (${c})` : ''} — kérlek, használd a teljes nevét.`,
    unavailable: () => 'Nem tudtam kikeresni az eszközöket a Home Assistantban, ezért nem készítettem elő semmit. Kérlek, próbáld újra.',
    too_large: () => 'A Home Assistant eszközökről adott válasza túl nagy ahhoz, hogy elolvassam, ezért nem készítettem elő semmit.',
  },
};
const targetNotice = (lang, problems) => {
  const table = TARGET_TEXT[lang] || TARGET_TEXT.en;
  return problems.map(({ problem, ref, candidates }) => table[problem](
    ref, candidates.map((c) => `${c.name}: ${c.id}`).join(', '),
  )).join(' ');
};

module.exports = { DEGRADE_TEXT, SUPPORTED_LANGS, langOf, budgetNotice, tokenRefusedNotice, refusalNotice, targetNotice, TARGET_TEXT };
