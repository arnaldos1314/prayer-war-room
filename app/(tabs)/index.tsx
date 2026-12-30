import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { User } from '@supabase/supabase-js';
import * as Speech from 'expo-speech';
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Dimensions,
  FlatList,
  Linking,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  SafeAreaView,
  ScrollView,
  Share,
  StatusBar,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import PrayerForm from '../../components/PrayerForm';
import { usePrayerRequests, PrayerRequest } from '../../hooks/usePrayerRequests';
import { CATEGORIES, SPECIAL_MODES, TEXTS } from '../../constants/prayer';
import { supabase } from '../../lib/supabase';
import {
  deletePrayer,
  fetchAllPrayersForPastor,
  fetchPrayers,
  updatePrayerStatus,
} from '../../services/prayerService';
import { TrendInsight, analyzeTrends } from '../../services/victoriaService';
import { Prayer } from '../../types/prayer';

// ─────────────────────────────────────────────────────────────
//  WEB HELPERS + CONSTANTS
// ─────────────────────────────────────────────────────────────
const toFlag = (code: string | null): string => {
  if (!code || code.length < 2) return '';
  try {
    return String.fromCodePoint(
      ...code.toUpperCase().slice(0, 2).split('').map(c => 0x1F1E6 + c.charCodeAt(0) - 65)
    );
  } catch { return ''; }
};

const timeAgo = (d: string): string => {
  const diff = Date.now() - new Date(d).getTime();
  const m = Math.floor(diff / 60_000);
  if (m < 1)  return 'ahora';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
};

const getInitials = (name: string) =>
  name.trim().split(/\s+/).map(n => n[0] ?? '').join('').slice(0, 2).toUpperCase();

const getStatusStep = (r: PrayerRequest): number => {
  if (r.status === 'victory')   return 2;
  if (r.status === 'in_battle') return 1;
  return 0;
};

const WEB_NAV = [
  { icon: 'mail-outline',          label: 'Bandeja',          key: 'incoming'     },
  { icon: 'shield-outline',        label: 'En Batalla',       key: 'in_battle'    },
  { icon: 'trophy-outline',        label: 'Victorias',        key: 'victory'      },
  { icon: 'people-circle-outline', label: 'Pared de Oración', key: 'wall'         },
  { icon: 'people-outline',        label: 'Intercesores',     key: 'intercesores' },
  { icon: 'settings-outline',      label: 'Ajustes',          key: 'ajustes'      },
  { icon: 'bar-chart-outline',     label: 'Estadísticas',     key: 'stats'        },
] as const;
type NavKey = typeof WEB_NAV[number]['key'];

const CHIPS = ['Urgente', 'Salud', 'Familia', 'Finanzas', 'Trabajo'];

const CAT_COLORS: Record<string, string> = {
  salud:    '#dc2626',
  familia:  '#db2777',
  finanzas: '#2563eb',
  trabajo:  '#d97706',
  otro:     '#6D5BD0',
};

const NEW_CATS = ['salud', 'familia', 'finanzas', 'trabajo', 'otro'] as const;

// ─────────────────────────────────────────────────────────────
//  AI SUGGESTION  (Anthropic Claude Haiku)
// ─────────────────────────────────────────────────────────────
type AISuggestion = { verse: string; verseRef: string; prayer: string; encouragement: string };

async function getAISuggestion(
  content: string,
  category: string,
  context: 'member' | 'pastor' = 'member'
): Promise<AISuggestion> {
  const systemPrompt = context === 'member'
    ? `Eres un pastor espiritual compasivo. Cuando alguien comparte una petición de oración, respondes con: un versículo bíblico relevante, una oración corta guiada (2-3 oraciones), y una palabra de aliento breve. Responde SOLO en JSON válido, sin markdown.`
    : `Eres un asistente pastoral. Sugiere un versículo bíblico y una nota pastoral breve para que el pastor ore por esta petición. Responde SOLO en JSON válido, sin markdown.`;

  const userPrompt = `Petición de oración - Categoría: ${category}\nContenido: "${content}"\n\nResponde en este formato JSON exacto:\n{\n  "verse": "texto del versículo aquí",\n  "verseRef": "Libro capítulo:versículo",\n  "prayer": "oración guiada aquí",\n  "encouragement": "palabra de aliento breve aquí"\n}`;

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.EXPO_PUBLIC_ANTHROPIC_KEY!,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 500,
        messages: [{ role: 'user', content: userPrompt }],
        system: systemPrompt,
      }),
    });
    const data = await response.json();
    const text = data.content[0].text;
    return JSON.parse(text);
  } catch (e) {
    return {
      verse: 'No os ha sobrevenido ninguna tentación que no sea humana; pero fiel es Dios.',
      verseRef: '1 Corintios 10:13',
      prayer: 'Señor, te traemos esta situación y confiamos en Tu fidelidad. Guía, sana y fortalece a quien te busca en este momento.',
      encouragement: 'Dios es fiel y está contigo en este momento. Él tiene el control.',
    };
  }
}

// ─────────────────────────────────────────────────────────────
//  TWO-STEP AI FLOW: verse options → guided prayer
// ─────────────────────────────────────────────────────────────
type VerseOption = { verse: string; verseRef: string; angle: string };
type GuidedPrayer = { prayer: string; encouragement: string };

async function callAnthropic(systemPrompt: string, userPrompt: string, maxTokens: number): Promise<string> {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.EXPO_PUBLIC_ANTHROPIC_KEY!,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5',
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: userPrompt }],
      system: systemPrompt,
    }),
  });
  const data = await response.json();
  const text = data.content[0].text;
  return text;
}

async function getVerseOptions(content: string, category: string): Promise<VerseOption[]> {
  const systemPrompt = `Eres un consejero pastoral. Dada una petición de oración, sugiere 3 versículos bíblicos DIFERENTES y específicamente relevantes al contenido — cada uno desde un ángulo distinto (promesa, consuelo, guía práctica). Responde SOLO JSON.`;
  const userPrompt = `Petición (${category}): "${content}"\nResponde en este JSON exacto:\n{"options": [\n  {"verse": "...", "verseRef": "...", "angle": "Promesa"},\n  {"verse": "...", "verseRef": "...", "angle": "Consuelo"},\n  {"verse": "...", "verseRef": "...", "angle": "Guía"}\n]}`;
  try {
    const text = await callAnthropic(systemPrompt, userPrompt, 700);
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed.options) && parsed.options.length > 0) return parsed.options;
    throw new Error('Invalid options shape');
  } catch (e) {
    console.error('Verse options failed:', e);
    return [
      { verse: 'Mi Dios, pues, suplirá todo lo que os falta conforme a sus riquezas en gloria en Cristo Jesús.', verseRef: 'Filipenses 4:19', angle: 'Promesa' },
      { verse: 'Venid a mí todos los que estáis trabajados y cargados, y yo os haré descansar.', verseRef: 'Mateo 11:28', angle: 'Consuelo' },
      { verse: 'Fíate de Jehová de todo tu corazón, y no te apoyes en tu propia prudencia.', verseRef: 'Proverbios 3:5', angle: 'Guía' },
    ];
  }
}

async function getGuidedPrayer(
  content: string, category: string, chosenVerse: string, chosenVerseRef: string
): Promise<GuidedPrayer> {
  const systemPrompt = `Eres un mentor de oración. Tu trabajo NO es parafrasear un versículo — es ENSEÑAR a la persona cómo orar sobre SU situación específica, usando el versículo como fundamento de fe, no como contenido principal.

La oración debe:
1. Abrir nombrando 2-3 detalles CONCRETOS de la situación que la persona mencionó (sus palabras y temas exactos — ej: si menciona deudas, ansiedad, préstamos — nombrarlos directamente, no genéricamente)
2. Reconocer honestamente el peso emocional de lo que vive (sin minimizarlo)
3. Presentar esos elementos concretos ante Dios y pedir algo específico y accionable (sabiduría para finanzas, paz en medio de la incertidumbre, provisión concreta)
4. Incluir un momento de pausa/reflexión: "Tómate un momento para nombrar ante Dios..." (invita a la persona a añadir sus propias palabras)
5. Cerrar conectando con la promesa del versículo elegido AL FINAL, como ancla de fe — no como apertura

La oración debe sentirse como si un mentor espiritual estuviera sentado contigo, conoce tu situación en detalle, y te está guiando paso a paso — no como un texto leído rápido. 6-8 oraciones. Incluye un momento de pausa donde se invita a la persona a añadir sus propias palabras.

Formato: primera persona plural ('Señor, te traemos...'), lenguaje cálido pero específico, NUNCA genérico. Evita frases tipo 'en este momento', 'confiamos en tu fidelidad' como apertura — empieza nombrando la situación real.

Responde SOLO JSON válido.`;
  const userPrompt = `Situación completa de la persona: "${content}"
Categoría: ${category}
Versículo elegido como ancla: "${chosenVerse}" (${chosenVerseRef})

Identifica 2-3 elementos CONCRETOS de la situación (cosas específicas que la persona mencionó: deudas, préstamos, ansiedad, decisiones pendientes, etc.) y constrúyelos en la oración.

Responde:
{"prayer": "oración de 6-8 oraciones que nombra elementos concretos, incluye un momento de pausa y termina conectando con el versículo", "encouragement": "una frase breve y práctica — no genérica — sobre qué hacer hoy con esta oración"}`;
  try {
    const text = await callAnthropic(systemPrompt, userPrompt, 900);
    return JSON.parse(text);
  } catch (e) {
    console.error('Guided prayer failed:', e);
    return {
      prayer: `Señor, traemos ante ti la situación de ${category} que estamos viviendo — las cargas, las dudas, lo que nos quita la paz. Te pedimos sabiduría para los próximos pasos y te entregamos lo que no podemos controlar. Confiamos en tu promesa: "${chosenVerse}" (${chosenVerseRef}).`,
      encouragement: 'Vuelve a esta oración hoy antes de tomar cualquier decisión sobre esta situación.',
    };
  }
}

// ─────────────────────────────────────────────────────────────
//  SERMON SUGGESTION  (Anthropic Claude Haiku)
// ─────────────────────────────────────────────────────────────
type SermonSuggestion = { title: string; verse: string; verseRef: string; outline: string[]; encouragement: string };

async function getSermonSuggestion(context: string): Promise<SermonSuggestion> {
  const systemPrompt = `Eres un asistente homilético pastoral. Basándote en el estado actual de las peticiones de oración del ministerio, sugiere un sermón relevante. Responde SOLO en JSON válido, sin markdown ni texto adicional.`;
  const userPrompt = `Estado del ministerio:\n${context}\n\nSugiere un sermón en este formato JSON exacto:\n{\n  "title": "Título del sermón",\n  "verse": "Texto del versículo principal",\n  "verseRef": "Libro capítulo:versículo",\n  "outline": ["Punto 1", "Punto 2", "Punto 3"],\n  "encouragement": "Palabra de aliento para el pastor"\n}`;
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.EXPO_PUBLIC_ANTHROPIC_KEY!,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5', max_tokens: 600,
        messages: [{ role: 'user', content: userPrompt }],
        system: systemPrompt,
      }),
    });
    const data = await response.json();
    return JSON.parse(data.content[0].text);
  } catch {
    return {
      title: 'La fidelidad de Dios en tiempos de prueba',
      verse: 'El que comenzó en vosotros la buena obra, la perfeccionará hasta el día de Jesucristo.',
      verseRef: 'Filipenses 1:6',
      outline: ['La promesa de Dios en la adversidad', 'El poder de la oración comunitaria', 'Victorias que glorifican a Dios'],
      encouragement: 'Tu ministerio de oración está transformando vidas. Sigue adelante con fe.',
    };
  }
}

// ─────────────────────────────────────────────────────────────
//  FLOCK INSIGHT  (Anthropic Claude Haiku)
// ─────────────────────────────────────────────────────────────
type FlockInsight = { insight: string; verse: string; verseRef: string };

async function getFlockInsight(context: string): Promise<FlockInsight> {
  const systemPrompt = `Eres un consejero pastoral con sabiduría bíblica. Analiza el estado espiritual del rebaño basándote en las peticiones de oración y ofrece una perspectiva pastoral profunda. Responde SOLO en JSON válido, sin markdown.`;
  const userPrompt = `Datos del rebaño:\n${context}\n\nResponde en este formato JSON exacto:\n{\n  "insight": "Perspectiva pastoral sobre el estado espiritual del rebaño (2-3 oraciones)",\n  "verse": "Versículo bíblico de aliento y guía",\n  "verseRef": "Libro capítulo:versículo"\n}`;
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.EXPO_PUBLIC_ANTHROPIC_KEY!,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5', max_tokens: 400,
        messages: [{ role: 'user', content: userPrompt }],
        system: systemPrompt,
      }),
    });
    const data = await response.json();
    return JSON.parse(data.content[0].text);
  } catch {
    return {
      insight: 'El rebaño está buscando a Dios con fervor. Las peticiones reflejan un pueblo que confía en la soberanía divina. Continúa guiándoles con oración y la Palabra.',
      verse: 'Cuidad de vosotros mismos, y de todo el rebaño en que el Espíritu Santo os ha puesto por obispos.',
      verseRef: 'Hechos 20:28',
    };
  }
}

// ─────────────────────────────────────────────────────────────
//  COUNTRY LIST
// ─────────────────────────────────────────────────────────────
const COUNTRIES = [
  { code: 'US', name: 'Estados Unidos' }, { code: 'MX', name: 'México' },
  { code: 'CO', name: 'Colombia' },       { code: 'AR', name: 'Argentina' },
  { code: 'PE', name: 'Perú' },           { code: 'CL', name: 'Chile' },
  { code: 'VE', name: 'Venezuela' },      { code: 'EC', name: 'Ecuador' },
  { code: 'GT', name: 'Guatemala' },      { code: 'CU', name: 'Cuba' },
  { code: 'DO', name: 'República Dominicana' }, { code: 'HN', name: 'Honduras' },
  { code: 'SV', name: 'El Salvador' },    { code: 'NI', name: 'Nicaragua' },
  { code: 'CR', name: 'Costa Rica' },     { code: 'PA', name: 'Panamá' },
  { code: 'BO', name: 'Bolivia' },        { code: 'PY', name: 'Paraguay' },
  { code: 'UY', name: 'Uruguay' },        { code: 'PR', name: 'Puerto Rico' },
  { code: 'ES', name: 'España' },         { code: 'BR', name: 'Brasil' },
  { code: 'OTHER', name: 'Otro' },
] as const;

// Web-only HTML select for country — falls back to TextInput on native
const CountrySelect = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => {
  if (Platform.OS === 'web') {
    return (
      <select
        value={value}
        onChange={(e: any) => onChange(e.target.value)}
        style={{
          width: '100%', padding: '12px 14px', borderRadius: 12,
          background: 'rgba(255,255,255,0.05)',
          border: '1px solid rgba(255,255,255,0.1)',
          color: '#2D2A3E', fontSize: 14, marginBottom: 12,
          appearance: 'none', WebkitAppearance: 'none',
          cursor: 'pointer',
        } as any}
      >
        <option value="" style={{ background: 'rgba(255,255,255,0.72)' }}>Selecciona tu país</option>
        {COUNTRIES.map(c => (
          <option key={c.code} value={c.code} style={{ background: 'rgba(255,255,255,0.72)' }}>{c.name}</option>
        ))}
      </select>
    );
  }
  return (
    <TextInput
      style={{ backgroundColor: 'rgba(255,255,255,0.05)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.10)', borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, color: '#2D2A3E', fontSize: 14, marginBottom: 12 }}
      placeholder="Código de país (CO, MX…)"
      placeholderTextColor="#9D98AD"
      value={value}
      onChangeText={v => onChange(v.toUpperCase().slice(0, 2))}
      maxLength={2}
      autoCapitalize="characters"
    />
  );
};

// ─────────────────────────────────────────────────────────────
//  WHATSAPP HELPERS
//  Build wa.me links (open a chat, optionally pre-filled) and group-share
//  links (open WhatsApp with a message ready to paste into a community/group).
// ─────────────────────────────────────────────────────────────
// Verse of the day — rotates daily (day-of-year picks one)
const VERSES = [
  { text: 'No os ha sobrevenido ninguna tentación que no sea humana; mas fiel es Dios.', ref: '1 Corintios 10:13' },
  { text: 'Echad toda vuestra ansiedad sobre él, porque él tiene cuidado de vosotros.', ref: '1 Pedro 5:7' },
  { text: 'El Señor es mi pastor; nada me faltará.', ref: 'Salmos 23:1' },
  { text: 'Todo lo puedo en Cristo que me fortalece.', ref: 'Filipenses 4:13' },
  { text: 'Esforzaos y cobrad ánimo; no temáis, porque Jehová tu Dios estará contigo.', ref: 'Josué 1:9' },
  { text: 'Venid a mí todos los que estáis trabajados y cargados, y yo os haré descansar.', ref: 'Mateo 11:28' },
  { text: 'Y sabemos que a los que aman a Dios, todas las cosas les ayudan a bien.', ref: 'Romanos 8:28' },
];
const VERSE_OF_DAY = VERSES[Math.floor((Date.now() / 86400000)) % VERSES.length];

const waDigits = (phone?: string | null) => (phone || '').replace(/[^0-9]/g, '');

// Open a 1:1 chat with a person, optionally with a pre-written message.
const openWhatsApp = (phone?: string | null, message?: string) => {
  const num = waDigits(phone);
  const text = message ? `?text=${encodeURIComponent(message)}` : '';
  if (!num) {
    // No number on file — open WhatsApp's share sheet so the pastor picks the chat.
    Linking.openURL(`https://wa.me/${text}`);
    return;
  }
  Linking.openURL(`https://wa.me/${num}${text}`);
};

// Open WhatsApp with a message ready to paste (into a group/community/status).
const shareWhatsApp = (message: string) => {
  Linking.openURL(`https://wa.me/?text=${encodeURIComponent(message)}`);
};

// ─────────────────────────────────────────────────────────────
//  WEB CRM LAYOUT  (real Supabase data)
// ─────────────────────────────────────────────────────────────
function WebCRM() {
  const [modoHoy,     setModoHoy]     = useState(false);
  const [activeNav,   setActiveNav]   = useState<NavKey>('incoming');

  // On narrow/mobile web the sidebar sits on top; after picking a section,
  // scroll down to the content so the tap doesn't look like nothing happened.
  const scrollToContent = () => {
    if (IS_NARROW && typeof document !== 'undefined') {
      setTimeout(() => {
        const el = document.getElementById('crm-content-anchor');
        if (el && (el as any).scrollIntoView) (el as any).scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    }
  };
  // Scroll to a specific anchor id (e.g. the new-petition form) on narrow screens.
  const scrollToId = (id: string) => {
    if (IS_NARROW && typeof document !== 'undefined') {
      setTimeout(() => {
        const el = document.getElementById(id);
        if (el && (el as any).scrollIntoView) (el as any).scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 120);
    }
  };

  const STATUS_KEYS: readonly NavKey[] = ['incoming', 'in_battle', 'victory'];
  const statusFilter = STATUS_KEYS.includes(activeNav) ? activeNav : undefined;

  const {
    requests, loading, updateStatus, savePastorNote, insertRequest,
  } = usePrayerRequests(statusFilter, modoHoy);
  const [activeChip,  setActiveChip]  = useState<string | null>(null);
  const [search,      setSearch]      = useState('');
  const [selected,    setSelected]    = useState<PrayerRequest | null>(null);
  const [hoveredId,   setHoveredId]   = useState<string | null>(null);
  const [note,        setNote]        = useState('');
  const [interSearch, setInterSearch] = useState('');
  const [localAssign, setLocalAssign] = useState<Record<string, string>>({});

  // New prayer form state
  const [showNewForm,  setShowNewForm]  = useState(false);
  const [newName,      setNewName]      = useState('');
  const [newCountry,   setNewCountry]   = useState('');
  const [newCat,       setNewCat]       = useState<string>('salud');
  const [newContent,   setNewContent]   = useState('');
  const [newUrgent,    setNewUrgent]    = useState(false);
  const [submitting,   setSubmitting]   = useState(false);
  const [submitErr,    setSubmitErr]    = useState('');
  const [noteSaving,   setNoteSaving]   = useState(false);

  // Current user identity
  const [currentUserRole, setCurrentUserRole] = useState<string | null>(null);
  const [currentUserName, setCurrentUserName] = useState('');
  const [profile,         setProfile]         = useState<{ id?: string; full_name?: string | null; role?: string; church?: string | null; country?: string | null; phone?: string | null; city?: string | null } | null>(null);
  const [profileLoading,  setProfileLoading]  = useState(true);

  // Onboarding — first-run 3-step welcome
  const [onboardingDone, setOnboardingDone] = useState<boolean | null>(null);
  const [onboardStep, setOnboardStep] = useState(0);
  useEffect(() => {
    AsyncStorage.getItem('@war_room_onboarded').then(v => setOnboardingDone(v === 'true'));
  }, []);
  const finishOnboarding = () => {
    AsyncStorage.setItem('@war_room_onboarded', 'true');
    setOnboardingDone(true);
  };

  // Ajustes — role management
  const [allProfiles,     setAllProfiles]     = useState<any[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(false);
  const [roleUpdating,    setRoleUpdating]    = useState<string | null>(null);

  // Intercesores panel
  const [intercessors,    setIntercessors]    = useState<any[]>([]);
  const [interLoading,    setInterLoading]    = useState(false);

  // Member directory (Intercesores tab → "Miembros del Ministerio")
  const [memberDirectory,   setMemberDirectory]   = useState<any[]>([]);
  const [memberDirLoading,  setMemberDirLoading]  = useState(false);
  const [memberSearch,      setMemberSearch]      = useState('');

  // Cache of requester profiles for wall pending cards, keyed by user_id
  const [profileCache, setProfileCache] = useState<Record<string, any>>({});
  const [showInterForm,   setShowInterForm]   = useState(false);
  const [interName,       setInterName]       = useState('');
  const [interEmail,      setInterEmail]      = useState('');
  const [interPhone,      setInterPhone]      = useState('');
  const [interCountry,    setInterCountry]    = useState('');
  const [interNota,       setInterNota]       = useState('');
  const [interSubmitting, setInterSubmitting] = useState(false);
  const [interErr,        setInterErr]        = useState('');

  // Profile completion (PART 2)
  const [profileNombre,      setProfileNombre]      = useState('');
  const [profileIglesia,     setProfileIglesia]     = useState('');
  const [profilePaisSetup,   setProfilePaisSetup]   = useState('');
  const [profileTelefono,    setProfileTelefono]    = useState('');
  const [profileCiudad,      setProfileCiudad]      = useState('');
  const [profileEditVisible, setProfileEditVisible] = useState(false);

  // Requester info shown to pastor in CRM detail
  const [requesterProfile, setRequesterProfile] = useState<any | null>(null);
  const [profileSaving,    setProfileSaving]    = useState(false);
  const [profileErr,       setProfileErr]       = useState('');
  const [currentUserId,    setCurrentUserId]    = useState<string | null>(null);

  // Prayer Wall (PART 3)
  const [wallRequests,     setWallRequests]     = useState<any[]>([]);
  const [wallLoading,      setWallLoading]      = useState(false);
  const [wallTab,          setWallTab]          = useState<'approved' | 'pending' | 'victories'>('approved');
  const [wallPendingCount, setWallPendingCount] = useState(0);

  // Visibility selector in new form (PART 4)
  const [newVisibility,    setNewVisibility]    = useState<'private' | 'circle' | 'congregation'>('congregation');
  const [newAnonymous,     setNewAnonymous]     = useState(false);

  // Member personal view (PART 5)
  const [memberCircle,     setMemberCircle]     = useState<'personal' | 'family' | 'friends' | 'ministry'>('personal');
  const [memberPrayers,    setMemberPrayers]    = useState<any[]>([]);
  const [memberLoading,    setMemberLoading]    = useState(false);
  const [memberTotalCount, setMemberTotalCount] = useState<number | null>(null);
  const [memberShowForm,   setMemberShowForm]   = useState(false);
  const [memberContent,    setMemberContent]    = useState('');
  const [memberCat,        setMemberCat]        = useState('salud');
  const [memberVisibility, setMemberVisibility] = useState<'private' | 'circle' | 'congregation'>('private');
  const [memberAnonymous,  setMemberAnonymous]  = useState(false);
  const [memberUrgent,     setMemberUrgent]     = useState(false);
  const [memberSubmitting, setMemberSubmitting] = useState(false);
  const [memberErr,        setMemberErr]        = useState('');

  // AI Suggestion — Member (Feature 1A)
  const [memberAiVisible,    setMemberAiVisible]    = useState(false);
  const [memberAiLoading,    setMemberAiLoading]    = useState(false);
  const [memberAiSuggestion, setMemberAiSuggestion] = useState<AISuggestion | null>(null);
  const [memberAiRequestId,  setMemberAiRequestId]  = useState<string | null>(null);
  const [memberAiSaving,     setMemberAiSaving]     = useState(false);
  const [lastInsertedId,     setLastInsertedId]     = useState<string | null>(null);

  // AI Suggestion — Pastor (Feature 1B)
  const [aiSuggestion, setAiSuggestion] = useState<AISuggestion | null>(null);
  const [aiLoading,    setAiLoading]    = useState(false);

  // Two-step AI flow — Member (verse options → guided prayer)
  const [verseOptions,  setVerseOptions]  = useState<VerseOption[] | null>(null);
  const [selectedVerse, setSelectedVerse] = useState<VerseOption | null>(null);
  const [guidedPrayer,  setGuidedPrayer]  = useState<GuidedPrayer | null>(null);
  const [guidedLoading, setGuidedLoading] = useState(false);
  const [memberAiContent, setMemberAiContent] = useState('');
  const [memberAiCat,     setMemberAiCat]     = useState('otro');

  // Post-save follow-up (share with family / congregation)
  const [aiSavedStage,     setAiSavedStage]     = useState(false);
  const [aiSavedRequestId, setAiSavedRequestId] = useState<string | null>(null);
  const [aiSharing,        setAiSharing]        = useState(false);

  // Ministry code (pastor) + join-by-code (member)
  const [ministryInvite,        setMinistryInvite]        = useState<any | null>(null);
  const [ministryInviteLoading, setMinistryInviteLoading] = useState(false);
  const [joinCode,              setJoinCode]              = useState('');
  const [joinCodeError,         setJoinCodeError]         = useState('');
  const [joinCodeSuccess,       setJoinCodeSuccess]       = useState(false);
  const [joinCodeSubmitting,    setJoinCodeSubmitting]    = useState(false);

  // Prayer answered celebration
  const [celebrationVisible, setCelebrationVisible] = useState(false);
  const [celebrationRequest, setCelebrationRequest] = useState<any | null>(null);
  const [testimonyText,      setTestimonyText]      = useState('');
  const [shareTestimony,     setShareTestimony]     = useState(false);
  const [testimonySaving,    setTestimonySaving]    = useState(false);

  // Edit / delete member prayers
  const [editingPrayer,   setEditingPrayer]   = useState<any | null>(null);
  const [editContent,     setEditContent]     = useState('');
  const [editCat,         setEditCat]         = useState('salud');
  const [editUrgent,      setEditUrgent]      = useState(false);
  const [editSaving,      setEditSaving]      = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);

  // Analytics (Feature 2)
  const [analyticsData,     setAnalyticsData]     = useState<any[]>([]);
  const [analyticsProfiles, setAnalyticsProfiles] = useState<any[]>([]);
  const [analyticsLoading,  setAnalyticsLoading]  = useState(false);

  // Sermon AI suggestion
  const [sermonSuggestion, setSermonSuggestion] = useState<SermonSuggestion | null>(null);
  const [sermonLoading,    setSermonLoading]    = useState(false);

  // Flock insight (auto-runs with analytics)
  const [flockInsight,        setFlockInsight]        = useState<FlockInsight | null>(null);
  const [flockInsightLoading, setFlockInsightLoading] = useState(false);

  // Member Circles
  const [circles,              setCircles]              = useState<any[]>([]);
  const [circleSearch,         setCircleSearch]         = useState('');
  const [searchResults,        setSearchResults]        = useState<any[]>([]);
  const [circleTab,            setCircleTab]            = useState<'members' | 'add'>('members');
  const [circleInviting,       setCircleInviting]       = useState<string | null>(null);
  const [pendingInvitations,   setPendingInvitations]   = useState<any[]>([]);
  const [pendingInviteCount,   setPendingInviteCount]   = useState(0);
  const [selectedCircleType,   setSelectedCircleType]   = useState<'family' | 'friends' | 'ministry'>('friends');
  const searchDebounceRef    = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchedProfileIdsRef = React.useRef<Set<string>>(new Set());

  // Fetch current user's profile — single source of truth
  // Auto-creates a profile from email if none exists so the gate never shows on login
  useEffect(() => {
    const loadProfile = async () => {
      try {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) return;
        setCurrentUserId(user.id);
        const { data } = await supabase
          .from('profiles')
          .select('id, full_name, role, church, country, phone, city')
          .eq('id', user.id)
          .single();
        if (!data || !data.full_name) {
          const emailName = user.email?.split('@')[0] || 'Usuario';
          await supabase.from('profiles').upsert(
            { id: user.id, full_name: emailName, role: 'user' },
            { onConflict: 'id' }
          );
          const syntheticProfile = { id: user.id, full_name: emailName, role: 'user', church: null, country: null };
          setProfile(syntheticProfile);
          setCurrentUserRole('user');
          setCurrentUserName(emailName);
        } else {
          setProfile(data);
          setCurrentUserRole(data.role ?? 'user');
          setCurrentUserName(data.full_name ?? '');
        }
      } finally {
        setProfileLoading(false);
      }
    };
    loadProfile();
  }, []);

  // Initial wall pending count (for sidebar badge)
  useEffect(() => {
    supabase
      .from('prayer_requests')
      .select('id')
      .eq('wall_pending', true)
      .eq('wall_approved', false)
      .then(({ data }) => setWallPendingCount((data ?? []).length));
  }, []);

  // Fetch all profiles for Ajustes panel
  useEffect(() => {
    if (activeNav === 'ajustes') {
      setProfilesLoading(true);
      supabase
        .from('profiles')
        .select('id, full_name, role, church, country, phone, city')
        .order('created_at', { ascending: true })
        .limit(500)
        .then(({ data, error }) => {
          if (!error) setAllProfiles(data ?? []);
          setProfilesLoading(false);
        });
      // Load (or auto-create) the pastor's ministry code — one per pastor
      if (currentUserId) {
        (async () => {
          const { data } = await supabase
            .from('invitations')
            .select('*')
            .eq('inviter_id', currentUserId)
            .eq('circle_type', 'ministry')
            .limit(1);
          // Reuse existing code only if it's a plain 6-digit number
          // (legacy rows may have alphanumeric codes that members can't type)
          if (data && data.length > 0 && /^\d{6}$/.test(data[0].code ?? '')) {
            setMinistryInvite(data[0]);
            return;
          }
          // No valid code yet — generate a plain 6-digit one
          const code = Math.floor(100000 + Math.random() * 900000).toString();
          const { data: created, error } = await supabase.from('invitations').upsert({
            inviter_id:  currentUserId,
            ministry_id: currentUserId,
            circle_type: 'ministry',
            code,
          }, { onConflict: 'inviter_id,circle_type' }).select().single();
          if (error) console.error('[MinistryCode] auto-create failed:', error);
          setMinistryInvite(created ?? null);
        })();
      }
    }
  }, [activeNav, currentUserId]);

  const handleRoleChange = async (userId: string, newRole: string) => {
    setRoleUpdating(userId);
    await supabase.from('profiles').update({ role: newRole }).eq('id', userId);
    setAllProfiles(prev => prev.map(p => p.id === userId ? { ...p, role: newRole } : p));
    setMemberDirectory(prev => prev.map(p => p.id === userId ? { ...p, role: newRole } : p));
    setRoleUpdating(null);
  };

  // Fetch intercessors when panel becomes active
  useEffect(() => {
    if (activeNav === 'intercesores') {
      setInterLoading(true);
      supabase
        .from('profiles')
        .select('*')
        .in('role', ['pastor', 'intercessor'])
        .then(({ data }) => { setIntercessors(data ?? []); setInterLoading(false); });
    }
  }, [activeNav]);

  // Fetch member directory (everyone connected via ministry circles) when panel becomes active
  useEffect(() => {
    if (activeNav === 'intercesores' && currentUserId) {
      setMemberDirLoading(true);
      (async () => {
        const { data: circleRows } = await supabase
          .from('circles')
          .select('member_id, status, created_at')
          .eq('owner_id', currentUserId)
          .eq('circle_type', 'ministry')
          .eq('status', 'accepted');

        const memberIds = (circleRows ?? []).map((c: any) => c.member_id).filter(Boolean);
        if (memberIds.length === 0) {
          setMemberDirectory([]);
          setMemberDirLoading(false);
          return;
        }

        const { data: profs } = await supabase
          .from('profiles')
          .select('id, full_name, role, phone, city, country, church')
          .in('id', memberIds);

        const merged = (profs ?? []).map((p: any) => ({
          ...p,
          joined_at: circleRows?.find((c: any) => c.member_id === p.id)?.created_at ?? null,
        }));
        setMemberDirectory(merged);
        setMemberDirLoading(false);
      })();
    }
  }, [activeNav, currentUserId]);

  // Fetch + cache requester profiles for wall pending cards
  // Use a ref to track already-fetched IDs so this effect only depends on wallRequests
  useEffect(() => {
    const pendingIds = wallRequests
      .filter((r: any) => r.wall_pending && !r.wall_approved && r.user_id)
      .map((r: any) => r.user_id as string);
    const missing = Array.from(new Set(pendingIds.filter(id => !fetchedProfileIdsRef.current.has(id))));
    if (missing.length === 0) return;
    missing.forEach(id => fetchedProfileIdsRef.current.add(id));
    supabase
      .from('profiles')
      .select('id, full_name, phone, city, country, church')
      .in('id', missing)
      .then(({ data }) => {
        if (!data) return;
        setProfileCache(prev => {
          const next = { ...prev };
          data.forEach((p: any) => { next[p.id] = p; });
          return next;
        });
      });
  }, [wallRequests]);

  // Fetch wall requests when panel becomes active
  useEffect(() => {
    if (activeNav === 'wall') {
      setWallLoading(true);
      supabase
        .from('prayer_requests')
        .select('*')
        .or('wall_approved.eq.true,wall_pending.eq.true')
        .order('created_at', { ascending: false })
        .then(({ data }) => {
          const all = (data ?? []) as any[];
          setWallRequests(all);
          setWallPendingCount(all.filter((r: any) => r.wall_pending && !r.wall_approved).length);
          setWallLoading(false);
        });
    }
  }, [activeNav]);

  // Fetch analytics data when stats panel becomes active
  useEffect(() => {
    if (activeNav === 'stats') {
      setAnalyticsLoading(true);
      setFlockInsight(null);
      setSermonSuggestion(null);
      Promise.all([
        supabase
          .from('prayer_requests')
          .select('category, status, country_code, created_at, victory_date, assigned_to, urgent')
          .eq('space_type', 'ministry'),
        supabase
          .from('profiles')
          .select('id, full_name')
          .in('role', ['pastor', 'intercessor']),
      ]).then(([{ data: reqs }, { data: profs }]) => {
        const loadedReqs = reqs ?? [];
        setAnalyticsData(loadedReqs);
        setAnalyticsProfiles(profs ?? []);
        setAnalyticsLoading(false);
        // Auto-run flock insight
        if (loadedReqs.length > 0) {
          const totalReqs = loadedReqs.length;
          const victoryReqs = loadedReqs.filter((r: any) => r.status === 'victory').length;
          const urgentReqs = loadedReqs.filter((r: any) => r.urgent).length;
          const topCat = Object.entries(
            loadedReqs.reduce((acc: any, r: any) => { if (r.category) acc[r.category] = (acc[r.category] ?? 0) + 1; return acc; }, {})
          ).sort((a: any, b: any) => b[1] - a[1])[0]?.[0] ?? 'otro';
          const ctx = `Ministerio con ${totalReqs} peticiones totales. Victorias: ${victoryReqs} (${Math.round((victoryReqs/totalReqs)*100)}%). Peticiones urgentes activas: ${urgentReqs}. Categoría principal: ${topCat}. Intercesores activos: ${(profs ?? []).length}.`;
          setFlockInsightLoading(true);
          getFlockInsight(ctx).then(insight => {
            setFlockInsight(insight);
            setFlockInsightLoading(false);
          });
        }
      });
    }
  }, [activeNav]);

  const handleAddIntercessor = async () => {
    if (!interName.trim() || !interEmail.trim()) { setInterErr('Nombre y email son requeridos.'); return; }
    setInterSubmitting(true); setInterErr('');
    try {
      const tempPassword = Math.random().toString(36).slice(-10) + Math.random().toString(36).slice(-4).toUpperCase();
      const { error } = await supabase.auth.signUp({
        email: interEmail.trim(),
        password: tempPassword,
        options: { data: { full_name: interName.trim(), role: 'intercessor' } },
      });
      if (error) throw error;
      const addedEmail = interEmail.trim();
      setInterName(''); setInterEmail(''); setInterPhone(''); setInterCountry(''); setInterNota('');
      setShowInterForm(false);
      const { data } = await supabase.from('profiles').select('*').in('role', ['pastor', 'intercessor']);
      setIntercessors(data ?? []);
      // Show the temp password so the pastor can share it with the new intercessor
      Alert.alert(
        '✅ Intercesor añadido',
        `Cuenta creada para ${addedEmail}.\n\nContraseña temporal:\n${tempPassword}\n\nCompártela con el intercesor para que pueda iniciar sesión y cambiarla.`,
        [{ text: 'Copiar y cerrar', onPress: () => {} }]
      );
    } catch (err: any) {
      setInterErr(err.message ?? 'Error al agregar');
    } finally {
      setInterSubmitting(false);
    }
  };

  // ── Profile completion handler (PART 2) ──
  const handleProfileSave = async () => {
    if (!profileNombre.trim()) { setProfileErr('Ingresa tu nombre.'); return; }
    setProfileSaving(true); setProfileErr('');
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('No autenticado');
      const { error } = await supabase.from('profiles').upsert({
        id: user.id,
        full_name: profileNombre.trim(),
        church: profileIglesia.trim() || null,
        country: profilePaisSetup.trim() || null,
        phone: profileTelefono.trim() || null,
        city: profileCiudad.trim() || null,
      });
      if (error) throw error;
      // Only update local state on success so gate/form don't close on error
      const name = profileNombre.trim();
      setCurrentUserName(name);
      setProfile(prev => ({
        ...prev,
        full_name: name,
        church: profileIglesia.trim() || null,
        country: profilePaisSetup.trim() || null,
        phone: profileTelefono.trim() || null,
        city: profileCiudad.trim() || null,
      }));
      setProfileEditVisible(false);
    } catch (err: any) {
      setProfileErr(err.message ?? 'Error al guardar');
    } finally {
      setProfileSaving(false);
    }
  };

  const openProfileEdit = () => {
    setProfileNombre(profile?.full_name ?? '');
    setProfileIglesia(profile?.church ?? '');
    setProfilePaisSetup(profile?.country ?? '');
    setProfileTelefono(profile?.phone ?? '');
    setProfileCiudad(profile?.city ?? '');
    setProfileErr('');
    setProfileEditVisible(true);
  };

  // ── Wall handlers (PART 3) ──
  const handleWallApprove = async (id: string) => {
    await supabase.from('prayer_requests').update({ wall_approved: true, wall_pending: false }).eq('id', id);
    setWallRequests(prev => prev.map((r: any) => r.id === id ? { ...r, wall_approved: true, wall_pending: false } : r));
    setWallPendingCount(prev => Math.max(0, prev - 1));
  };

  const handleWallReject = async (id: string) => {
    await supabase.from('prayer_requests').update({ wall_approved: false, wall_pending: false }).eq('id', id);
    setWallRequests(prev => prev.filter((r: any) => r.id !== id));
    setWallPendingCount(prev => Math.max(0, prev - 1));
  };

  const handleWallPray = async (id: string) => {
    const req = wallRequests.find((r: any) => r.id === id);
    if (!req) return;
    const newCount = (req.pray_count ?? 0) + 1;
    setWallRequests(prev => prev.map((r: any) => r.id === id ? { ...r, pray_count: newCount } : r));
    await supabase.from('prayer_requests').update({ pray_count: newCount }).eq('id', id);
  };

  // ── Member personal space handlers (PART 5) ──
  const fetchMemberPrayers = useCallback(async () => {
    if (!currentUserId) return;
    setMemberLoading(true);
    const spaceMap: Record<string, string> = { personal: 'personal', family: 'family', friends: 'family', ministry: 'ministry' };
    const { data } = await supabase
      .from('prayer_requests')
      .select('*')
      .eq('user_id', currentUserId)
      .eq('space_type', spaceMap[memberCircle] ?? 'personal')
      .order('created_at', { ascending: false });
    setMemberPrayers(data ?? []);
    setMemberLoading(false);
  }, [currentUserId, memberCircle]);

  // Total request count across ALL circles — drives the welcome empty state
  const fetchMemberTotalCount = useCallback(async () => {
    if (!currentUserId) return;
    const { count } = await supabase
      .from('prayer_requests')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', currentUserId);
    setMemberTotalCount(count ?? 0);
  }, [currentUserId]);

  useEffect(() => {
    if (currentUserRole && currentUserRole !== 'pastor' && currentUserId) {
      fetchMemberPrayers();
      fetchMemberTotalCount();
    }
  }, [memberCircle, currentUserRole, currentUserId, fetchMemberPrayers, fetchMemberTotalCount]);

  const handleMemberSubmit = async () => {
    if (!memberContent.trim()) { setMemberErr('Escribe tu petición.'); return; }
    // Resolve the user id defensively — don't bail silently if state hasn't hydrated
    let uid = currentUserId;
    if (!uid) {
      const { data: { user } } = await supabase.auth.getUser();
      uid = user?.id ?? null;
      if (uid) setCurrentUserId(uid);
    }
    if (!uid) { setMemberErr('Tu sesión expiró. Vuelve a entrar.'); return; }
    setMemberSubmitting(true); setMemberErr('');
    const savedContent = memberContent.trim();
    const savedCat = memberCat;
    try {
      const spaceMap: Record<string, string> = { personal: 'personal', family: 'family', friends: 'family', ministry: 'ministry' };
      const { data: inserted, error: insErr } = await supabase.from('prayer_requests').insert({
        user_id:      uid,
        space_type:   spaceMap[memberCircle] ?? 'personal',
        category:     memberCat,
        title:        memberAnonymous ? null : (currentUserName.trim() || null),
        content:      memberContent.trim(),
        urgent:       memberUrgent,
        status:       'incoming',
        visibility:   memberVisibility,
        anonymous:    memberAnonymous,
        wall_pending: memberVisibility === 'congregation',
        wall_approved: false,
        pray_count:   0,
      }).select('id').single();

      // Surface a real failure instead of silently clearing the form
      if (insErr || !inserted) {
        setMemberErr(insErr?.message ?? 'No se pudo guardar. Intenta de nuevo.');
        setMemberSubmitting(false);
        return;
      }

      setMemberContent(''); setMemberUrgent(false); setMemberCat('salud');
      setMemberVisibility('private'); setMemberAnonymous(false);
      setMemberShowForm(false);
      fetchMemberPrayers();
      setMemberTotalCount(prev => (prev ?? 0) + 1);
      if (memberVisibility === 'congregation') setWallPendingCount(prev => prev + 1);

      // Trigger AI two-step flow: stage 1 — verse options
      const insertedId = (inserted as any)?.id ?? null;
      setMemberAiRequestId(insertedId);
      setLastInsertedId(insertedId);
      setMemberAiContent(savedContent);
      setMemberAiCat(savedCat);
      setVerseOptions(null);
      setSelectedVerse(null);
      setGuidedPrayer(null);
      setMemberAiVisible(true);
      setMemberAiLoading(true);
      getVerseOptions(savedContent, savedCat).then(opts => {
        setVerseOptions(opts);
        setMemberAiLoading(false);
      });
    } catch (err: any) {
      setMemberErr(err.message ?? 'Error al guardar');
    } finally {
      setMemberSubmitting(false);
    }
  };

  // Stage 1 → Stage 2: user picked a verse, generate the contextual prayer
  const handleSelectVerse = (option: VerseOption) => {
    setSelectedVerse(option);
    setGuidedPrayer(null);
    setGuidedLoading(true);
    getGuidedPrayer(memberAiContent, memberAiCat, option.verse, option.verseRef).then(gp => {
      setGuidedPrayer(gp);
      setGuidedLoading(false);
    });
  };

  const closeAiPanel = () => {
    setMemberAiVisible(false);
    setVerseOptions(null);
    setSelectedVerse(null);
    setGuidedPrayer(null);
    setMemberAiRequestId(null);
    setLastInsertedId(null);
    setAiSavedStage(false);
    setAiSavedRequestId(null);
  };

  const handleSaveAiToRequest = async () => {
    const targetId = lastInsertedId ?? memberAiRequestId;
    setMemberAiSaving(true);
    if (targetId && selectedVerse && guidedPrayer) {
      await supabase.from('prayer_requests').update({
        ai_verse:  `${selectedVerse.verse} — ${selectedVerse.verseRef} (${selectedVerse.angle})`,
        ai_prayer: guidedPrayer.prayer,
      }).eq('id', targetId);
      fetchMemberPrayers();
      // Show follow-up share prompt instead of closing
      setAiSavedRequestId(targetId);
      setAiSavedStage(true);
      setMemberAiSaving(false);
      return;
    }
    setMemberAiSaving(false);
    closeAiPanel();
  };

  // Share saved request with family circle (update, not new insert)
  const handleShareWithFamily = async () => {
    if (!aiSavedRequestId) { closeAiPanel(); return; }
    setAiSharing(true);
    await supabase.from('prayer_requests').update({
      visibility: 'circle',
      space_type: 'family',
    }).eq('id', aiSavedRequestId);
    setAiSharing(false);
    fetchMemberPrayers();
    closeAiPanel();
  };

  // Send saved request to congregation wall (pending pastor approval)
  const handleShareWithCongregation = async () => {
    if (!aiSavedRequestId) { closeAiPanel(); return; }
    setAiSharing(true);
    await supabase.from('prayer_requests').update({
      visibility: 'congregation',
      wall_pending: true,
      wall_approved: false,
    }).eq('id', aiSavedRequestId);
    setAiSharing(false);
    setWallPendingCount(prev => prev + 1);
    fetchMemberPrayers();
    closeAiPanel();
  };

  // ── Edit / delete member prayers ──
  const startEditPrayer = (item: any) => {
    setEditingPrayer(item);
    setEditContent(item.content ?? '');
    setEditCat(item.category ?? 'salud');
    setEditUrgent(!!item.urgent);
    setMemberShowForm(false);
    setCircleTab('members');
    setDeleteConfirmId(null);
  };

  const handleEditSave = async () => {
    if (!editingPrayer || !editContent.trim()) return;
    setEditSaving(true);
    await supabase.from('prayer_requests').update({
      content:    editContent.trim(),
      category:   editCat,
      urgent:     editUrgent,
      updated_at: new Date().toISOString(),
    }).eq('id', editingPrayer.id);
    setEditSaving(false);
    setEditingPrayer(null);
    fetchMemberPrayers();
  };

  const handleDeletePrayerRequest = async (id: string) => {
    await supabase.from('prayer_requests').delete().eq('id', id);
    setDeleteConfirmId(null);
    if (editingPrayer?.id === id) setEditingPrayer(null);
    setMemberTotalCount(prev => Math.max(0, (prev ?? 1) - 1));
    fetchMemberPrayers();
  };

  // ── Circles (Member) ──
  const fetchCircles = useCallback(async () => {
    if (!currentUserId) return;
    const { data } = await supabase
      .from('circles')
      .select('*')
      .or(`owner_id.eq.${currentUserId},member_id.eq.${currentUserId}`)
      .eq('status', 'accepted');
    setCircles(data ?? []);
  }, [currentUserId]);

  const fetchPendingInvitations = useCallback(async () => {
    if (!currentUserId) return;
    const { data } = await supabase
      .from('circles')
      .select('*')
      .eq('member_id', currentUserId)
      .eq('status', 'pending');
    const inv = data ?? [];
    setPendingInvitations(inv);
    setPendingInviteCount(inv.length);
  }, [currentUserId]);

  useEffect(() => {
    if (currentUserId && currentUserRole && currentUserRole !== 'pastor') {
      fetchCircles();
      fetchPendingInvitations();
    }
  }, [currentUserId, currentUserRole, fetchCircles, fetchPendingInvitations]);

  const searchMembers = useCallback((query: string) => {
    setCircleSearch(query);
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    if (!query.trim()) { setSearchResults([]); return; }
    searchDebounceRef.current = setTimeout(async () => {
      const { data } = await supabase
        .from('profiles')
        .select('id, full_name')
        .ilike('full_name', `%${query.trim()}%`)
        .neq('id', currentUserId ?? '')
        .limit(10);
      setSearchResults(data ?? []);
    }, 400);
  }, [currentUserId]);

  const inviteToCircle = async (memberId: string) => {
    if (!currentUserId) return;
    setCircleInviting(memberId);
    await supabase.from('circles').insert({
      owner_id:    currentUserId,
      member_id:   memberId,
      circle_type: selectedCircleType,
      status:      'pending',
    });
    setCircleInviting(null);
    setCircleSearch('');
    setSearchResults([]);
  };

  const acceptCircle = async (circleId: string) => {
    await supabase.from('circles').update({ status: 'accepted' }).eq('id', circleId);
    await fetchPendingInvitations();
    await fetchCircles();
  };

  const declineCircle = async (circleId: string) => {
    await supabase.from('circles').update({ status: 'declined' }).eq('id', circleId);
    await fetchPendingInvitations();
  };

  // ── Pastor ministry code (6 digits, one per pastor) ──
  const handleGenerateMinistryInvite = async () => {
    if (!currentUserId) return;
    setMinistryInviteLoading(true);
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const { data, error } = await supabase
      .from('invitations')
      .upsert({
        inviter_id:  currentUserId,
        ministry_id: currentUserId,
        circle_type: 'ministry',
        code,
      }, { onConflict: 'inviter_id,circle_type' })
      .select()
      .single();
    if (error) console.error('[MinistryCode] regenerate failed:', error);
    setMinistryInvite(data ?? null);
    setMinistryInviteLoading(false);
  };

  // ── Member joins ministry by 6-digit code ──
  const handleJoinByCode = async () => {
    if (!currentUserId || joinCode.trim().length !== 6) {
      setJoinCodeError('Código no válido');
      return;
    }
    setJoinCodeSubmitting(true);
    setJoinCodeError('');
    const { data: invite, error: lookupErr } = await supabase
      .from('invitations')
      .select('inviter_id')
      .eq('code', joinCode.trim())
      .eq('circle_type', 'ministry')
      .single();
    if (!invite || lookupErr) {
      setJoinCodeError('Código no válido');
      setJoinCodeSubmitting(false);
      return;
    }
    const { error: insertErr } = await supabase.from('circles').insert({
      owner_id:    invite.inviter_id,
      member_id:   currentUserId,
      circle_type: 'ministry',
      status:      'accepted',
    });
    setJoinCodeSubmitting(false);
    if (insertErr) {
      setJoinCodeError('No se pudo unir. Intenta de nuevo.');
      return;
    }
    setJoinCodeSuccess(true);
    setJoinCode('');
    fetchCircles();
  };

  // ── Prayer answered celebration ──
  const handleMarkAnswered = async (item: any) => {
    await supabase.from('prayer_requests').update({
      status:       'victory',
      victory_date: new Date().toISOString(),
    }).eq('id', item.id);
    setCelebrationRequest(item);
    setTestimonyText('');
    setShareTestimony(false);
    setCelebrationVisible(true);
    fetchMemberPrayers();
  };

  const handleSaveTestimony = async () => {
    if (!celebrationRequest) { setCelebrationVisible(false); return; }
    setTestimonySaving(true);
    const updates: any = {};
    if (testimonyText.trim()) updates.testimony = testimonyText.trim();
    if (shareTestimony && testimonyText.trim()) {
      updates.visibility    = 'congregation';
      updates.wall_approved = true;
      updates.wall_pending  = false;
    }
    if (Object.keys(updates).length > 0) {
      await supabase.from('prayer_requests').update(updates).eq('id', celebrationRequest.id);
    }
    setTestimonySaving(false);
    setCelebrationVisible(false);
    setCelebrationRequest(null);
    fetchMemberPrayers();
  };

  // Fetch requester profile for the pastor detail panel
  // (skipped for walk-ins created by the pastor themselves)
  useEffect(() => {
    if (!selected?.user_id || selected.user_id === currentUserId) {
      setRequesterProfile(null);
      return;
    }
    supabase
      .from('profiles')
      .select('full_name, phone, city, country, church')
      .eq('id', selected.user_id)
      .single()
      .then(({ data }) => setRequesterProfile(data ?? null));
  }, [selected?.user_id, currentUserId]);

  // Keep selected fresh when realtime updates arrive
  useEffect(() => {
    if (selected) {
      const fresh = requests.find(r => r.id === selected.id);
      if (fresh) setSelected(fresh);
    }
  }, [requests]);

  // Pre-fill note when switching selected request
  const selectRequest = (r: PrayerRequest) => {
    setSelected(r);
    setNote(r.pastor_note ?? '');
    setInterSearch('');
    setShowNewForm(false);
    setAiSuggestion(null);
    setAiLoading(false);
  };

  // Stats computed from all requests regardless of modoHoy filter
  const allReqs = requests;
  const stats = {
    active:       allReqs.filter(r => r.status !== 'victory').length,
    unassigned:   allReqs.filter(r => !r.assigned_to && r.status === 'incoming').length,
    battle:       allReqs.filter(r => r.status === 'in_battle').length,
    victoriasHoy: allReqs.filter(r => r.status === 'victory').length,
  };

  // Filtered feed — status already filtered by hook, apply chip + search here
  const filtered = requests.filter(r => {
    if (activeChip === 'Urgente' && !r.urgent) return false;
    if (activeChip && activeChip !== 'Urgente' && r.category !== activeChip.toLowerCase()) return false;
    if (search) {
      const q = search.toLowerCase();
      if (!r.title?.toLowerCase().includes(q) && !r.content.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  // Save note to DB
  const handleSaveNote = async () => {
    if (!selected) return;
    setNoteSaving(true);
    await savePastorNote(selected.id, note);
    setNoteSaving(false);
  };

  // Submit new prayer request
  const handleSubmitNew = async () => {
    if (!newContent.trim()) { setSubmitErr('La petición no puede estar vacía.'); return; }
    setSubmitting(true); setSubmitErr('');
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('No autenticado');
      const { error } = await insertRequest({
        user_id:      user.id,
        space_type:   'ministry',
        category:     newCat,
        title:        newName.trim() || null,
        content:      newContent.trim(),
        country_code: newCountry.toUpperCase().trim() || null,
        urgent:       newUrgent,
        status:       'incoming',
        visibility:   newVisibility,
        anonymous:    newAnonymous,
        wall_pending: newVisibility === 'congregation',
        wall_approved: false,
        pray_count:   0,
      });
      if (error) throw error;
      setNewName(''); setNewCountry(''); setNewCat('salud');
      setNewContent(''); setNewUrgent(false);
      setNewVisibility('congregation'); setNewAnonymous(false);
      setShowNewForm(false);
      if (newVisibility === 'congregation') setWallPendingCount(prev => prev + 1);
    } catch (err: any) {
      setSubmitErr(err.message ?? 'Error al guardar');
    } finally {
      setSubmitting(false);
    }
  };

  const selectedCatColor = selected ? (CAT_COLORS[selected.category ?? ''] ?? '#6D5BD0') : '#6D5BD0';
  const statusStep = selected ? getStatusStep(selected) : 0;

  // ── Loading gate — wait for profile fetch and onboarding flag before rendering ──
  if (profileLoading || onboardingDone === null) {
    return (
      <View style={[w.root, { justifyContent: 'center', alignItems: 'center' }]}>
        <ActivityIndicator color="#6D5BD0" size="large" />
      </View>
    );
  }

  // PART 2 — Profile completion screen (shown when full_name is missing)
  if (!profile?.full_name?.trim()) {
    return (
      <View style={[w.root, { flexDirection: 'column', justifyContent: 'center', alignItems: 'center' }]}>
        <ScrollView contentContainerStyle={{ paddingHorizontal: 32, paddingVertical: 40, alignItems: 'center', maxWidth: 400, width: '100%', alignSelf: 'center' as any }}>
          <Ionicons name="person-circle-outline" size={56} color="#6D5BD0" />
          <Text style={{ color: '#2D2A3E', fontFamily: 'Georgia, serif', fontSize: 24, fontWeight: '700', marginTop: 16, marginBottom: 6 }}>Completa tu perfil</Text>
          <Text style={{ color: '#9D98AD', fontSize: 14, textAlign: 'center', marginBottom: 28 }}>
            Antes de continuar, dinos cómo llamarte.
          </Text>

          <Text style={[w.sectionLbl, { alignSelf: 'flex-start' as any }]}>NOMBRE COMPLETO *</Text>
          <TextInput
            style={[w.formInput as any, { marginBottom: 16, width: '100%' as any }]}
            placeholder="Tu nombre completo"
            placeholderTextColor="#9D98AD"
            value={profileNombre}
            onChangeText={setProfileNombre}
            autoCapitalize="words"
          />

          <Text style={[w.sectionLbl, { alignSelf: 'flex-start' as any }]}>TELÉFONO / WHATSAPP (opcional)</Text>
          <TextInput
            style={[w.formInput as any, { marginBottom: 16, width: '100%' as any }]}
            placeholder="+1 786 555 0123"
            placeholderTextColor="#9D98AD"
            value={profileTelefono}
            onChangeText={setProfileTelefono}
            keyboardType="phone-pad"
          />

          <Text style={[w.sectionLbl, { alignSelf: 'flex-start' as any }]}>CIUDAD (opcional)</Text>
          <TextInput
            style={[w.formInput as any, { marginBottom: 16, width: '100%' as any }]}
            placeholder="Tu ciudad"
            placeholderTextColor="#9D98AD"
            value={profileCiudad}
            onChangeText={setProfileCiudad}
          />

          <Text style={[w.sectionLbl, { alignSelf: 'flex-start' as any }]}>IGLESIA (opcional)</Text>
          <TextInput
            style={[w.formInput as any, { marginBottom: 16, width: '100%' as any }]}
            placeholder="Nombre de tu iglesia"
            placeholderTextColor="#9D98AD"
            value={profileIglesia}
            onChangeText={setProfileIglesia}
          />

          <Text style={[w.sectionLbl, { alignSelf: 'flex-start' as any }]}>PAÍS (opcional)</Text>
          <CountrySelect value={profilePaisSetup} onChange={setProfilePaisSetup} />

          {profileErr ? <Text style={{ color: '#f87171', fontSize: 12, marginBottom: 12 }}>{profileErr}</Text> : null}

          <Pressable
            style={[w.victoriaBtn, { backgroundColor: '#6D5BD0', width: '100%' as any }]}
            onPress={handleProfileSave}
            disabled={profileSaving}
          >
            {profileSaving
              ? <ActivityIndicator color="#fff" />
              : <Text style={[w.victoriaTxt, { color: '#fff' }]}>Continuar →</Text>}
          </Pressable>

          <Pressable onPress={() => supabase.auth.signOut()} style={{ marginTop: 20 }}>
            <Text style={{ color: '#9D98AD', fontSize: 13 }}>Cerrar sesión</Text>
          </Pressable>
        </ScrollView>
      </View>
    );
  }

  // ── First-run onboarding (3 steps) — shown once per device after profile is set ──
  if (onboardingDone === false) {
    const STEPS = [
      { icon: 'heart', grad: ['#6D5BD0', '#8B7FE8'], title: 'Tu cuarto de guerra', body: 'Un espacio para llevar tus peticiones a Dios, por categorías, y ver cómo Él responde.' },
      { icon: 'users-group', grad: ['#E8846B', '#F0997B'], title: 'Oren juntos', body: 'Comparte peticiones con tu familia, tus amigos o toda la congregación. Nadie ora solo.' },
      { icon: 'trophy', grad: ['#C99A3E', '#E0B85C'], title: 'Celebra las victorias', body: 'Marca cada oración respondida y comparte tu testimonio. Cada victoria fortalece la fe.' },
    ] as const;
    const step = STEPS[onboardStep];
    const last = onboardStep === STEPS.length - 1;
    return (
      <View style={[w.root, { flexDirection: 'column', justifyContent: 'center', alignItems: 'center', padding: 24 }]}>
        <View style={[{ maxWidth: 440, width: '100%' as any, alignItems: 'center', borderRadius: 28, paddingVertical: 48, paddingHorizontal: 28, backgroundColor: C.glass, borderWidth: 1, borderColor: C.glassLine, ...BLUR, ...GLASS_SHADOW }]}>
          <View style={[{ width: 112, height: 112, borderRadius: 34, alignItems: 'center', justifyContent: 'center', marginBottom: 32, ...GLASS_SHADOW },
            Platform.OS === 'web' ? ({ backgroundImage: `linear-gradient(145deg, ${step.grad[0]}, ${step.grad[1]})` } as any) : { backgroundColor: step.grad[0] }]}>
            <Ionicons name={step.icon as any} size={50} color="#fff" />
          </View>
          <Text style={{ fontFamily: 'Georgia, serif', fontSize: 34, fontWeight: '700', color: '#2D2A3E', textAlign: 'center', letterSpacing: -0.5, lineHeight: 40 }}>
            {step.title}
          </Text>
          <Text style={{ fontSize: 18, color: '#6B6680', textAlign: 'center', lineHeight: 28, marginTop: 18, maxWidth: 360 }}>
            {step.body}
          </Text>

          {/* Progress dots */}
          <View style={{ flexDirection: 'row', gap: 9, marginTop: 40, marginBottom: 36 }}>
            {STEPS.map((_, i) => (
              <View key={i} style={{ width: i === onboardStep ? 26 : 9, height: 9, borderRadius: 5, backgroundColor: i === onboardStep ? '#6D5BD0' : '#D9D3EA' }} />
            ))}
          </View>

          <Pressable
            style={[w.victoriaBtn, { backgroundColor: '#6D5BD0', width: '100%' as any, height: 58 }]}
            onPress={() => { if (last) finishOnboarding(); else setOnboardStep(s => s + 1); }}
          >
            <Text style={[w.victoriaTxt, { color: '#fff', fontSize: 18 }]}>{last ? 'Comenzar' : 'Siguiente'}</Text>
          </Pressable>
          {!last && (
            <Pressable onPress={finishOnboarding} style={{ marginTop: 18 }}>
              <Text style={{ color: '#9D98AD', fontSize: 15 }}>Saltar</Text>
            </Pressable>
          )}
        </View>
      </View>
    );
  }

  // "Mi perfil" — edit screen for existing users (same form, pre-filled)
  if (profileEditVisible) {
    return (
      <View style={[w.root, { flexDirection: 'column', justifyContent: 'center', alignItems: 'center' }]}>
        <ScrollView contentContainerStyle={{ paddingHorizontal: 32, paddingVertical: 40, alignItems: 'center', maxWidth: 400, width: '100%', alignSelf: 'center' as any }}>
          <Ionicons name="person-circle-outline" size={56} color="#6D5BD0" />
          <Text style={{ color: '#2D2A3E', fontFamily: 'Georgia, serif', fontSize: 24, fontWeight: '700', marginTop: 16, marginBottom: 28 }}>Mi perfil</Text>

          <Text style={[w.sectionLbl, { alignSelf: 'flex-start' as any }]}>NOMBRE COMPLETO *</Text>
          <TextInput
            style={[w.formInput as any, { marginBottom: 16, width: '100%' as any }]}
            placeholder="Tu nombre completo"
            placeholderTextColor="#9D98AD"
            value={profileNombre}
            onChangeText={setProfileNombre}
            autoCapitalize="words"
          />

          <Text style={[w.sectionLbl, { alignSelf: 'flex-start' as any }]}>TELÉFONO / WHATSAPP (opcional)</Text>
          <TextInput
            style={[w.formInput as any, { marginBottom: 16, width: '100%' as any }]}
            placeholder="+1 786 555 0123"
            placeholderTextColor="#9D98AD"
            value={profileTelefono}
            onChangeText={setProfileTelefono}
            keyboardType="phone-pad"
          />

          <Text style={[w.sectionLbl, { alignSelf: 'flex-start' as any }]}>CIUDAD (opcional)</Text>
          <TextInput
            style={[w.formInput as any, { marginBottom: 16, width: '100%' as any }]}
            placeholder="Tu ciudad"
            placeholderTextColor="#9D98AD"
            value={profileCiudad}
            onChangeText={setProfileCiudad}
          />

          <Text style={[w.sectionLbl, { alignSelf: 'flex-start' as any }]}>IGLESIA (opcional)</Text>
          <TextInput
            style={[w.formInput as any, { marginBottom: 16, width: '100%' as any }]}
            placeholder="Nombre de tu iglesia"
            placeholderTextColor="#9D98AD"
            value={profileIglesia}
            onChangeText={setProfileIglesia}
          />

          <Text style={[w.sectionLbl, { alignSelf: 'flex-start' as any }]}>PAÍS (opcional)</Text>
          <CountrySelect value={profilePaisSetup} onChange={setProfilePaisSetup} />

          {profileErr ? <Text style={{ color: '#f87171', fontSize: 12, marginBottom: 12 }}>{profileErr}</Text> : null}

          <Pressable
            style={[w.victoriaBtn, { backgroundColor: '#6D5BD0', width: '100%' as any }]}
            onPress={handleProfileSave}
            disabled={profileSaving}
          >
            {profileSaving
              ? <ActivityIndicator color="#fff" />
              : <Text style={[w.victoriaTxt, { color: '#fff' }]}>Guardar cambios</Text>}
          </Pressable>

          <Pressable onPress={() => setProfileEditVisible(false)} style={{ marginTop: 20 }}>
            <Text style={{ color: '#9D98AD', fontSize: 13 }}>Cancelar</Text>
          </Pressable>
        </ScrollView>
      </View>
    );
  }

  // PART 5 — Members see their personal prayer space
  if (currentUserRole !== 'pastor') {
    const MEMBER_CIRCLES = [
      { key: 'personal',  label: 'Personal',   icon: 'person-outline',  color: '#6D5BD0' },
      { key: 'family',    label: 'Familia',     icon: 'home-outline',    color: '#2563eb' },
      { key: 'friends',   label: 'Amigos',      icon: 'people-outline',  color: '#059669' },
      { key: 'ministry',  label: 'Ministerio',  icon: 'shield-outline',  color: '#d97706' },
    ] as const;
    const VIS_OPTIONS = [
      { key: 'private',      label: 'Privada',      desc: 'Solo yo',           icon: 'lock-closed-outline' },
      { key: 'circle',       label: 'Mi círculo',   desc: 'Familia y amigos',  icon: 'people-outline' },
      { key: 'congregation', label: 'Congregación', desc: 'Pared de oración',  icon: 'earth-outline' },
    ] as const;

    return (
      <View style={w.root}>
        {/* Sidebar */}
        <View style={w.sidebar}>
          <View style={w.sidebarBrand}>
            <Ionicons name="shield" size={22} color="#6D5BD0" />
            <Text style={w.sidebarBrandTxt}>War Room</Text>
          </View>
          <View style={w.pastorRow}>
            <View style={w.pastorAvatar}>
              <Text style={w.pastorAvatarTxt}>{getInitials(currentUserName || 'ME')}</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={w.pastorName}>{currentUserName || 'Hermano/a'}</Text>
              <Text style={w.pastorSub}>Miembro</Text>
            </View>
          </View>
          <View style={w.sidebarDivider} />
          {/* Circle switcher: vertical list on desktop, horizontal pill strip on mobile */}
          <View style={IS_NARROW ? ({ flexDirection: 'row', flexWrap: 'wrap', gap: 8 } as any) : undefined}>
          {MEMBER_CIRCLES.map(c => {
            const activeC = memberCircle === c.key;
            const onPick = () => {
              if (memberShowForm && memberContent.trim() &&
                  typeof window !== 'undefined' &&
                  !window.confirm('Tienes una petición sin guardar. ¿Descartarla y cambiar de espacio?')) return;
              setMemberCircle(c.key as any); setMemberShowForm(false); setCircleTab('members'); scrollToContent();
            };
            return IS_NARROW ? (
              <Pressable key={c.key} onPress={onPick}
                style={[{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 9, borderRadius: 99, borderWidth: 1 },
                  activeC ? { backgroundColor: '#6D5BD0', borderColor: '#6D5BD0' } : { backgroundColor: C.glassSoft, borderColor: C.hairline }]}>
                <Ionicons name={c.icon as any} size={16} color={activeC ? '#fff' : '#9D98AD'} />
                <Text style={{ fontSize: 13, fontWeight: '600', color: activeC ? '#fff' : '#6B6680' }}>{c.label}</Text>
              </Pressable>
            ) : (
              <Pressable key={c.key} style={[w.navItem, activeC && w.navItemActive]} onPress={onPick}>
                <Ionicons name={c.icon as any} size={18} color={activeC ? '#4B3FA6' : '#9D98AD'} />
                <Text style={[w.navLabel, activeC && w.navLabelActive]}>{c.label}</Text>
              </Pressable>
            );
          })}
          </View>

          {/* Mi equipo section — full detail on desktop; mobile keeps only join-code below */}
          {!IS_NARROW && <>
          <View style={w.sidebarDivider} />
          <Text style={[w.sectionLbl, { marginBottom: 8, marginLeft: 4 }]}>MI EQUIPO</Text>

          {pendingInviteCount > 0 && (
            <View style={{ backgroundColor: '#6D5BD022', borderRadius: 10, padding: 10, marginBottom: 8, borderWidth: 1, borderColor: '#6D5BD044' }}>
              <Text style={{ color: '#4B3FA6', fontSize: 12, fontWeight: '600' }}>
                🔔 {pendingInviteCount} invitación{pendingInviteCount > 1 ? 'es' : ''} pendiente{pendingInviteCount > 1 ? 's' : ''}
              </Text>
              {pendingInvitations.slice(0, 3).map((inv: any) => (
                <View key={inv.id} style={{ marginTop: 8 }}>
                  <Text style={{ color: '#cbd5e1', fontSize: 11, marginBottom: 4 }}>
                    Alguien te invitó a su círculo
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 6 }}>
                    <Pressable
                      style={{ backgroundColor: '#6D5BD0', borderRadius: 6, paddingHorizontal: 10, paddingVertical: 4 }}
                      onPress={() => acceptCircle(inv.id)}
                    >
                      <Text style={{ color: '#fff', fontSize: 11, fontWeight: '600' }}>Aceptar</Text>
                    </Pressable>
                    <Pressable
                      style={{ backgroundColor: '#EEEAFB', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 4 }}
                      onPress={() => declineCircle(inv.id)}
                    >
                      <Text style={{ color: '#9D98AD', fontSize: 11 }}>Rechazar</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          )}

          {circles.length === 0 ? (
            <Text style={{ color: '#1e293b', fontSize: 12, marginBottom: 8, marginLeft: 4 }}>Sin conexiones aún</Text>
          ) : (
            circles.slice(0, 4).map((c: any) => {
              const otherId = c.owner_id === currentUserId ? c.member_id : c.owner_id;
              const shortId = (otherId ?? '??').slice(0, 2).toUpperCase();
              return (
                <View key={c.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                  <View style={[w.assignedAvatarBig, { width: 28, height: 28, borderRadius: 14 }]}>
                    <Text style={[w.assignedAvatarTxt, { fontSize: 10 }]}>{shortId}</Text>
                  </View>
                  <Text style={{ color: '#6B6680', fontSize: 12, flex: 1 }} numberOfLines={1}>Miembro del círculo</Text>
                </View>
              );
            })
          )}
          </>}

          {/* Ministry join by code — important, visible on all screens */}
          {circles.some((c: any) => c.circle_type === 'ministry') ? (
            <Text style={{ color: '#4ade80', fontSize: 12, marginBottom: 10, marginLeft: 4 }}>✓ Conectado a tu ministerio</Text>
          ) : joinCodeSuccess ? (
            <Text style={{ color: '#4ade80', fontSize: 12, marginBottom: 10, marginLeft: 4 }}>Te uniste al ministerio ✓</Text>
          ) : (
            <View style={{ backgroundColor: 'rgba(255,255,255,0.72)', borderRadius: 10, padding: 10, marginBottom: 10, borderWidth: 1, borderColor: 'rgba(255,255,255,0.06)' }}>
              <Text style={{ color: '#6B6680', fontSize: 12, fontWeight: '600', marginBottom: 8 }}>¿Tu iglesia usa War Room?</Text>
              <TextInput
                style={{ backgroundColor: 'rgba(255,255,255,0.05)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.10)', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, color: '#2D2A3E', fontSize: 14, marginBottom: 8, letterSpacing: 2 }}
                placeholder="Código de 6 dígitos"
                placeholderTextColor="#9D98AD"
                value={joinCode}
                onChangeText={t => { setJoinCode(t.replace(/[^0-9]/g, '').slice(0, 6)); setJoinCodeError(''); }}
                keyboardType="numeric"
                maxLength={6}
              />
              {joinCodeError ? <Text style={{ color: '#f87171', fontSize: 11, marginBottom: 6 }}>{joinCodeError}</Text> : null}
              <Pressable
                style={{ backgroundColor: '#6D5BD0', borderRadius: 8, paddingVertical: 8, alignItems: 'center' }}
                disabled={joinCodeSubmitting}
                onPress={handleJoinByCode}
              >
                {joinCodeSubmitting
                  ? <ActivityIndicator size="small" color="#fff" />
                  : <Text style={{ color: '#fff', fontSize: 12, fontWeight: '600' }}>Unirme</Text>}
              </Pressable>
            </View>
          )}

          {!IS_NARROW && (
            <Pressable
              style={[w.navItem, { borderStyle: 'dashed', borderWidth: 1, borderColor: '#9D98AD', borderRadius: 8 }]}
              onPress={() => { setCircleTab('add'); setMemberShowForm(false); }}
            >
              <Ionicons name="person-add-outline" size={16} color="#9D98AD" />
              <Text style={[w.navLabel, { fontSize: 12 }]}>+ Agregar miembro</Text>
            </Pressable>
          )}

          <View style={{ flex: 1 }} />
          <Pressable style={w.signOutBtn} onPress={openProfileEdit}>
            <Ionicons name="person-outline" size={15} color="#9D98AD" />
            <Text style={w.signOutTxt}>Mi perfil</Text>
          </Pressable>
          <Pressable style={w.signOutBtn} onPress={() => supabase.auth.signOut()}>
            <Ionicons name="log-out-outline" size={15} color="#9D98AD" />
            <Text style={w.signOutTxt}>Salir</Text>
          </Pressable>
        </View>

        {/* Main area */}
        <View style={{ flex: 1 }} nativeID="crm-content-anchor">
          <View style={w.hero}>
            <Text style={w.heroVerse}>"{VERSE_OF_DAY.text}"</Text>
            <Text style={w.heroRef}>{VERSE_OF_DAY.ref}</Text>
          </View>
          <View style={[w.statsBar, { alignItems: 'center', paddingTop: 6 }]}>
            <Text style={{ color: '#2D2A3E', fontFamily: 'Georgia, serif', fontSize: 20, fontWeight: '700', flex: 1 }}>
              {MEMBER_CIRCLES.find(c => c.key === memberCircle)?.label ?? 'Personal'}
            </Text>
            <Pressable style={w.newBtn} onPress={() => { const opening = !memberShowForm; setMemberShowForm(opening); if (opening) scrollToId('member-form-anchor'); }}>
              <Ionicons name={memberShowForm ? 'close' : 'add'} size={16} color="#fff" />
              <Text style={w.newBtnTxt}>{memberShowForm ? 'Cancelar' : 'Nueva Petición'}</Text>
            </Pressable>
          </View>

          <View style={w.columns}>
            {/* Prayer list */}
            <View style={w.feed}>
              {memberLoading ? (
                <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                  <ActivityIndicator color="#6D5BD0" />
                </View>
              ) : memberTotalCount === 0 ? (
                /* Welcome empty state — user has 0 requests across ALL circles */
                <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', alignItems: 'center', padding: 32, gap: 0 }}>
                  <Ionicons name="heart-outline" size={64} color="#9D98AD" />
                  <Text style={{ color: '#2D2A3E', fontFamily: 'Georgia, serif', fontSize: 22, fontWeight: '700', marginTop: 20, textAlign: 'center' }}>
                    Bienvenido a tu War Room
                  </Text>
                  <Text style={{ color: '#9D98AD', fontSize: 14, textAlign: 'center', maxWidth: 320, marginTop: 10, lineHeight: 21 }}>
                    Este es tu espacio personal de oración. Empieza agregando tu primera petición.
                  </Text>
                  <Pressable
                    style={[w.newBtn, { marginTop: 24, paddingHorizontal: 24, paddingVertical: 12 }]}
                    onPress={() => { setMemberShowForm(true); setCircleTab('members'); scrollToId('member-form-anchor'); }}
                  >
                    <Ionicons name="add" size={18} color="#fff" />
                    <Text style={[w.newBtnTxt, { fontSize: 15 }]}>Nueva Petición</Text>
                  </Pressable>

                  {/* Secondary: join a ministry */}
                  <View style={[w.card, { marginTop: 40, padding: 20, maxWidth: 360, width: '100%' as any, alignItems: 'center' }]}>
                    <Text style={{ color: '#2D2A3E', fontSize: 15, fontWeight: '600', marginBottom: 6, textAlign: 'center' }}>
                      ¿Tu iglesia usa War Room?
                    </Text>
                    <Text style={{ color: '#9D98AD', fontSize: 13, textAlign: 'center', marginBottom: 16, lineHeight: 19 }}>
                      Conéctate con tu ministerio para sumar fuerzas en oración.
                    </Text>
                    <Pressable
                      style={{ borderWidth: 1, borderColor: '#9D98AD', borderRadius: 10, paddingHorizontal: 18, paddingVertical: 10 }}
                      onPress={() => { setCircleTab('add'); setSelectedCircleType('ministry'); setMemberShowForm(false); }}
                    >
                      <Text style={{ color: '#6B6680', fontSize: 13, fontWeight: '600' }}>Unirme a un ministerio</Text>
                    </Pressable>
                  </View>
                </ScrollView>
              ) : (
                <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 8 }}>
                  {memberPrayers.length === 0 && (
                    <View style={{ paddingTop: 48, alignItems: 'center', gap: 10 }}>
                      <Ionicons name="heart-outline" size={44} color="#1e293b" />
                      <Text style={{ color: '#9D98AD', fontSize: 14 }}>No hay peticiones en este espacio</Text>
                      <Text style={{ color: '#1e293b', fontSize: 12 }}>Toca "Nueva Petición" para agregar una</Text>
                    </View>
                  )}
                  {memberPrayers.map((item: any) => (
                    <View key={item.id} style={w.card}>
                      <View style={[w.cardRow, { marginBottom: 8 }]}>
                        <View style={[w.badge, { backgroundColor: (CAT_COLORS[item.category] ?? '#6D5BD0') + '22', borderColor: (CAT_COLORS[item.category] ?? '#6D5BD0') + '55' }]}>
                          <Text style={[w.badgeTxt, { color: CAT_COLORS[item.category] ?? '#6D5BD0' }]}>
                            {item.category ? item.category.charAt(0).toUpperCase() + item.category.slice(1) : 'Otro'}
                          </Text>
                        </View>
                        {item.urgent && <View style={w.urgentBadge}><Text style={w.urgentTxt}>⚡ URGENTE</Text></View>}
                        <Text style={w.cardTime}>{timeAgo(item.created_at)}</Text>
                        {/* Edit / delete actions */}
                        <Pressable style={{ padding: 4 }} onPress={() => startEditPrayer(item)}>
                          <Ionicons name="pencil-outline" size={15} color="#9D98AD" />
                        </Pressable>
                        <Pressable style={{ padding: 4 }} onPress={() => setDeleteConfirmId(prev => prev === item.id ? null : item.id)}>
                          <Ionicons name="trash-outline" size={15} color={deleteConfirmId === item.id ? '#ef4444' : '#9D98AD'} />
                        </Pressable>
                      </View>
                      {deleteConfirmId === item.id && (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 10, backgroundColor: '#7f1d1d22', borderRadius: 8, padding: 10, borderWidth: 1, borderColor: '#ef444444' }}>
                          <Text style={{ color: '#fca5a5', fontSize: 12, flex: 1 }}>¿Eliminar esta petición?</Text>
                          <Pressable
                            style={{ backgroundColor: '#ef4444', borderRadius: 6, paddingHorizontal: 12, paddingVertical: 5 }}
                            onPress={() => handleDeletePrayerRequest(item.id)}
                          >
                            <Text style={{ color: '#fff', fontSize: 12, fontWeight: '600' }}>Sí</Text>
                          </Pressable>
                          <Pressable
                            style={{ backgroundColor: '#EEEAFB', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 5 }}
                            onPress={() => setDeleteConfirmId(null)}
                          >
                            <Text style={{ color: '#6B6680', fontSize: 12 }}>No</Text>
                          </Pressable>
                        </View>
                      )}
                      <Text style={[w.cardExcerpt, { marginBottom: 8 }]}>{item.content}</Text>
                      <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' as any }}>
                        {item.visibility === 'congregation' && (
                          <View style={[w.badge, { backgroundColor: '#0c4a6e22', borderColor: '#0284c755' }]}>
                            <Text style={[w.badgeTxt, { color: '#38bdf8' }]}>
                              {item.wall_approved ? '🌍 En pared' : item.wall_pending ? '⏳ Pendiente' : '🌍 Congregación'}
                            </Text>
                          </View>
                        )}
                        {item.status === 'victory' && (
                          <View style={[w.badge, { backgroundColor: '#78350f22', borderColor: '#fbbf2455' }]}>
                            <Text style={[w.badgeTxt, { color: '#fbbf24' }]}>🏆 Victoria</Text>
                          </View>
                        )}
                        {(item.pray_count ?? 0) > 0 && (
                          <View style={[w.badge, { backgroundColor: '#EEEAFB', borderColor: '#6D5BD044' }]}>
                            <Text style={[w.badgeTxt, { color: '#4B3FA6' }]}>🙏 {item.pray_count}</Text>
                          </View>
                        )}
                      </View>
                      {item.status !== 'victory' && (
                        <Pressable
                          style={{ marginTop: 10, borderWidth: 1, borderColor: '#fbbf2455', backgroundColor: '#78350f22', borderRadius: 10, paddingVertical: 8, alignItems: 'center' }}
                          onPress={() => handleMarkAnswered(item)}
                        >
                          <Text style={{ color: '#fbbf24', fontSize: 13, fontWeight: '600' }}>🙌 Oración Concedida</Text>
                        </Pressable>
                      )}
                      {item.testimony && (
                        <View style={{ marginTop: 10, backgroundColor: '#78350f15', borderRadius: 10, padding: 10, borderLeftWidth: 3, borderLeftColor: '#fbbf24' }}>
                          <Text style={{ color: '#fbbf24', fontSize: 11, fontWeight: '700', marginBottom: 4 }}>TESTIMONIO</Text>
                          <Text style={{ color: '#d1c5a8', fontSize: 12, fontStyle: 'italic', lineHeight: 18 }}>{item.testimony}</Text>
                        </View>
                      )}
                    </View>
                  ))}
                </ScrollView>
              )}
            </View>

            {/* Form panel + AI overlay */}
            <View style={w.detail} nativeID="member-form-anchor">
              {editingPrayer ? (
                /* ── Edit prayer request ── */
                <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 40 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 20 }}>
                    <Text style={w.detailName}>Editar Petición</Text>
                    <Pressable style={{ marginLeft: 'auto' as any }} onPress={() => setEditingPrayer(null)}>
                      <Ionicons name="close" size={20} color="#9D98AD" />
                    </Pressable>
                  </View>

                  <Text style={w.sectionLbl}>CATEGORÍA</Text>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap' as any, gap: 8, marginBottom: 16 }}>
                    {NEW_CATS.map(cat => (
                      <Pressable key={cat} style={[w.catPill, editCat === cat && w.catPillActive]} onPress={() => setEditCat(cat)}>
                        <Text style={[w.catPillTxt, editCat === cat && { color: '#fff' }]}>
                          {cat.charAt(0).toUpperCase() + cat.slice(1)}
                        </Text>
                      </Pressable>
                    ))}
                  </View>

                  <Text style={w.sectionLbl}>PETICIÓN</Text>
                  <TextInput
                    style={[w.noteInput as any, { minHeight: 100, marginBottom: 16 }]}
                    placeholder="Escribe tu petición…"
                    placeholderTextColor="#9D98AD"
                    value={editContent}
                    onChangeText={setEditContent}
                    multiline
                    textAlignVertical="top"
                  />

                  <View style={[w.cardRow, { marginBottom: 20 }]}>
                    <Text style={[w.sectionLbl, { marginBottom: 0 }]}>¿URGENTE?</Text>
                    <Switch
                      value={editUrgent}
                      onValueChange={setEditUrgent}
                      trackColor={{ false: '#1e293b', true: '#6D5BD0' }}
                      thumbColor={editUrgent ? '#4B3FA6' : '#9D98AD'}
                    />
                  </View>

                  <Pressable
                    style={[w.victoriaBtn, { backgroundColor: '#6D5BD0' }]}
                    onPress={handleEditSave}
                    disabled={editSaving}
                  >
                    {editSaving
                      ? <ActivityIndicator color="#fff" />
                      : <Text style={[w.victoriaTxt, { color: '#fff' }]}>Guardar cambios</Text>}
                  </Pressable>
                </ScrollView>
              ) : circleTab === 'add' ? (
                <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 40 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 20 }}>
                    <Text style={w.detailName}>Agregar a mi equipo</Text>
                    <Pressable style={{ marginLeft: 'auto' as any }} onPress={() => setCircleTab('members')}>
                      <Ionicons name="close" size={20} color="#9D98AD" />
                    </Pressable>
                  </View>

                  <Text style={w.sectionLbl}>TIPO DE CÍRCULO</Text>
                  <View style={{ flexDirection: 'row', gap: 8, marginBottom: 16 }}>
                    {(['family', 'friends', 'ministry'] as const).map(t => (
                      <Pressable
                        key={t}
                        style={[w.catPill, selectedCircleType === t && w.catPillActive]}
                        onPress={() => setSelectedCircleType(t)}
                      >
                        <Text style={[w.catPillTxt, selectedCircleType === t && { color: '#fff' }]}>
                          {t === 'family' ? 'Familia' : t === 'friends' ? 'Amigos' : 'Ministerio'}
                        </Text>
                      </Pressable>
                    ))}
                  </View>

                  <Text style={w.sectionLbl}>BUSCAR MIEMBRO</Text>
                  <View style={[w.searchBar, { marginBottom: 12 }]}>
                    <Ionicons name="search-outline" size={16} color="#9D98AD" />
                    <TextInput
                      style={w.searchInput as any}
                      placeholder="Nombre del miembro…"
                      placeholderTextColor="#9D98AD"
                      value={circleSearch}
                      onChangeText={searchMembers}
                    />
                  </View>

                  {searchResults.length === 0 && circleSearch.trim().length > 0 && (
                    <Text style={{ color: '#9D98AD', fontSize: 13 }}>Sin resultados para "{circleSearch}"</Text>
                  )}
                  {searchResults.map((member: any) => (
                    <View key={member.id} style={[w.card, { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, marginBottom: 8 }]}>
                      <View style={[w.assignedAvatarBig, { width: 36, height: 36, borderRadius: 18 }]}>
                        <Text style={[w.assignedAvatarTxt, { fontSize: 12 }]}>{getInitials(member.full_name ?? '?')}</Text>
                      </View>
                      <Text style={{ color: '#2D2A3E', fontSize: 14, flex: 1 }}>{member.full_name}</Text>
                      <Pressable
                        style={[w.victoriaBtn, { paddingHorizontal: 16, paddingVertical: 8, marginBottom: 0, opacity: circleInviting === member.id ? 0.6 : 1 }]}
                        disabled={circleInviting === member.id}
                        onPress={() => inviteToCircle(member.id)}
                      >
                        {circleInviting === member.id
                          ? <ActivityIndicator size="small" color="#fff" />
                          : <Text style={[w.victoriaTxt, { color: '#fff', fontSize: 12 }]}>Invitar</Text>}
                      </Pressable>
                    </View>
                  ))}

                  {circles.length > 0 && (
                    <>
                      <Text style={[w.sectionLbl, { marginTop: 20 }]}>EQUIPO ACTUAL</Text>
                      {circles.map((c: any) => {
                        const otherId = c.owner_id === currentUserId ? c.member_id : c.owner_id;
                        const shortId = (otherId ?? '??').slice(0, 2).toUpperCase();
                        return (
                          <View key={c.id} style={[w.card, { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, marginBottom: 8 }]}>
                            <View style={[w.assignedAvatarBig, { width: 36, height: 36, borderRadius: 18 }]}>
                              <Text style={[w.assignedAvatarTxt, { fontSize: 12 }]}>{shortId}</Text>
                            </View>
                            <View style={{ flex: 1 }}>
                              <Text style={{ color: '#2D2A3E', fontSize: 13, fontWeight: '600' }}>Miembro del círculo</Text>
                              <Text style={{ color: '#9D98AD', fontSize: 11 }}>
                                {c.circle_type === 'family' ? 'Familia' : c.circle_type === 'friends' ? 'Amigos' : 'Ministerio'}
                              </Text>
                            </View>
                            <View style={[w.badge, { backgroundColor: '#14532d22', borderColor: '#4ade8044' }]}>
                              <Text style={[w.badgeTxt, { color: '#4ade80' }]}>Activo</Text>
                            </View>
                          </View>
                        );
                      })}
                    </>
                  )}
                </ScrollView>
              ) : memberAiVisible ? (
                <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 40 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 16 }}>
                    <Text style={{ fontSize: 20 }}>✨</Text>
                    <Text style={{ color: '#4B3FA6', fontSize: 16, fontWeight: '600', flex: 1 }}>Palabra para ti</Text>
                    <Pressable onPress={closeAiPanel}>
                      <Ionicons name="close" size={20} color="#9D98AD" />
                    </Pressable>
                  </View>

                  {aiSavedStage ? (
                    /* ── Post-save follow-up: share options ── */
                    <>
                      <View style={[w.aiCard, { marginBottom: 20, alignItems: 'center', paddingVertical: 24 }]}>
                        <Text style={{ fontSize: 28, marginBottom: 8 }}>✨</Text>
                        <Text style={{ color: '#2D2A3E', fontSize: 16, fontWeight: '600' }}>Tu oración está guardada</Text>
                      </View>

                      <Text style={{ color: '#6B6680', fontSize: 13, marginBottom: 14 }}>
                        ¿Quieres sumar más personas a esta oración?
                      </Text>

                      {circles.some((c: any) => c.circle_type === 'family') ? (
                        <Pressable
                          style={[w.aiCard, { marginBottom: 10, flexDirection: 'row', alignItems: 'center', gap: 12 }]}
                          disabled={aiSharing}
                          onPress={handleShareWithFamily}
                        >
                          <Text style={{ fontSize: 18 }}>👥</Text>
                          <Text style={{ color: '#c4b5fd', fontSize: 14, fontWeight: '500', flex: 1 }}>Compartir con mi familia</Text>
                          {aiSharing && <ActivityIndicator size="small" color="#4B3FA6" />}
                        </Pressable>
                      ) : (
                        <Pressable
                          style={[w.aiCard, { marginBottom: 10, flexDirection: 'row', alignItems: 'center', gap: 12 }]}
                          onPress={() => { closeAiPanel(); setCircleTab('add'); setSelectedCircleType('family'); setMemberShowForm(false); }}
                        >
                          <Text style={{ fontSize: 18 }}>👥</Text>
                          <Text style={{ color: '#c4b5fd', fontSize: 14, fontWeight: '500', flex: 1 }}>Conectar con mi familia</Text>
                          <Ionicons name="arrow-forward" size={15} color="#9D98AD" />
                        </Pressable>
                      )}

                      <Pressable
                        style={[w.aiCard, { marginBottom: 4, flexDirection: 'row', alignItems: 'center', gap: 12 }]}
                        disabled={aiSharing}
                        onPress={handleShareWithCongregation}
                      >
                        <Text style={{ fontSize: 18 }}>⛪</Text>
                        <Text style={{ color: '#c4b5fd', fontSize: 14, fontWeight: '500', flex: 1 }}>Pedir oración a mi congregación</Text>
                        {aiSharing && <ActivityIndicator size="small" color="#4B3FA6" />}
                      </Pressable>
                      <Text style={{ color: '#9D98AD', fontSize: 11, marginBottom: 16, marginLeft: 4 }}>
                        El pastor revisará antes de publicarla
                      </Text>

                      <Pressable
                        style={{ alignItems: 'center', paddingVertical: 12 }}
                        onPress={closeAiPanel}
                      >
                        <Text style={{ color: '#9D98AD', fontSize: 14 }}>Listo, gracias</Text>
                      </Pressable>
                    </>
                  ) : memberAiLoading ? (
                    /* Loading stage 1 */
                    <View style={[w.aiCard, { flexDirection: 'row', alignItems: 'center', gap: 12 }]}>
                      <ActivityIndicator color="#4B3FA6" />
                      <Text style={{ color: '#6B6680', fontSize: 13 }}>Buscando versículos para tu situación…</Text>
                    </View>
                  ) : selectedVerse ? (
                    /* ── STAGE 2 — selected verse + guided prayer ── */
                    <>
                      <View style={[w.aiCard, { marginBottom: 12, borderColor: '#6D5BD0', borderWidth: 1 }]}>
                        <Text style={{ color: '#4B3FA6', fontSize: 10, fontWeight: '700', letterSpacing: 1, textTransform: 'uppercase' as any, marginBottom: 8 }}>
                          {selectedVerse.angle}
                        </Text>
                        <Text style={{ color: '#c4b5fd', fontSize: 14, fontStyle: 'italic', lineHeight: 22 }}>
                          {selectedVerse.verse}
                        </Text>
                        <Text style={{ color: '#6D5BD0', fontSize: 12, textAlign: 'right', marginTop: 6 }}>
                          {selectedVerse.verseRef}
                        </Text>
                      </View>

                      {guidedLoading ? (
                        <View style={[w.aiCard, { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 12 }]}>
                          <ActivityIndicator color="#4B3FA6" />
                          <Text style={{ color: '#6B6680', fontSize: 13 }}>Escribiendo tu oración guiada…</Text>
                        </View>
                      ) : guidedPrayer ? (
                        <>
                          <View style={[w.aiCard, { marginBottom: 12 }]}>
                            <Text style={[w.sectionLbl, { marginBottom: 6 }]}>🙏 ORACIÓN GUIADA</Text>
                            <Text style={{ color: '#6B6680', fontSize: 13, lineHeight: 20 }}>
                              {guidedPrayer.prayer}
                            </Text>
                          </View>

                          <View style={[w.aiCard, { marginBottom: 20 }]}>
                            <Text style={{ color: '#2D2A3E', fontSize: 14, fontStyle: 'italic', lineHeight: 22 }}>
                              💡 {guidedPrayer.encouragement}
                            </Text>
                          </View>

                          <Pressable
                            style={[w.victoriaBtn, { backgroundColor: '#6D5BD0', marginBottom: 10 }]}
                            onPress={handleSaveAiToRequest}
                            disabled={memberAiSaving}
                          >
                            {memberAiSaving
                              ? <ActivityIndicator color="#fff" />
                              : <Text style={[w.victoriaTxt, { color: '#fff' }]}>Guardar con mi petición</Text>}
                          </Pressable>
                        </>
                      ) : null}

                      <Pressable
                        style={{ alignItems: 'center', paddingVertical: 10 }}
                        onPress={() => { setSelectedVerse(null); setGuidedPrayer(null); }}
                      >
                        <Text style={{ color: '#4B3FA6', fontSize: 13 }}>← Elegir otro versículo</Text>
                      </Pressable>
                    </>
                  ) : verseOptions ? (
                    /* ── STAGE 1 — pick one of 3 verses ── */
                    <>
                      <Text style={{ color: '#6B6680', fontSize: 13, marginBottom: 14 }}>
                        Elige el versículo que más resuene contigo:
                      </Text>
                      {verseOptions.map((opt, i) => (
                        <Pressable
                          key={i}
                          style={({ pressed }) => [w.aiCard, { marginBottom: 10 }, pressed && { borderColor: '#6D5BD0', opacity: 0.9 }]}
                          onPress={() => handleSelectVerse(opt)}
                        >
                          <Text style={{ color: '#4B3FA6', fontSize: 10, fontWeight: '700', letterSpacing: 1, textTransform: 'uppercase' as any, marginBottom: 8 }}>
                            {opt.angle}
                          </Text>
                          <Text style={{ color: '#c4b5fd', fontSize: 14, fontStyle: 'italic', lineHeight: 22 }}>
                            {opt.verse}
                          </Text>
                          <Text style={{ color: '#6D5BD0', fontSize: 12, textAlign: 'right', marginTop: 6 }}>
                            {opt.verseRef}
                          </Text>
                        </Pressable>
                      ))}
                      <Pressable
                        style={{ alignItems: 'center', paddingVertical: 10 }}
                        onPress={closeAiPanel}
                      >
                        <Text style={{ color: '#9D98AD', fontSize: 13 }}>Cerrar</Text>
                      </Pressable>
                    </>
                  ) : null}
                </ScrollView>
              ) : memberShowForm ? (
                <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 40 }}>
                  <Text style={w.detailName}>Nueva Petición</Text>
                  <Text style={{ color: '#9D98AD', fontSize: 12, marginBottom: 20, marginTop: 4 }}>
                    {MEMBER_CIRCLES.find(c => c.key === memberCircle)?.label}
                  </Text>

                  {/* Petition text comes FIRST — that's what the person wants to say */}
                  <Text style={w.sectionLbl}>¿POR QUÉ QUIERES ORAR?</Text>
                  <TextInput
                    style={[w.noteInput as any, { minHeight: 120, marginBottom: 20 }]}
                    placeholder="Escribe tu petición de oración…"
                    placeholderTextColor="#9D98AD"
                    value={memberContent}
                    onChangeText={setMemberContent}
                    multiline
                    textAlignVertical="top"
                  />

                  <Text style={w.sectionLbl}>CATEGORÍA</Text>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap' as any, gap: 8, marginBottom: 16 }}>
                    {NEW_CATS.map(cat => (
                      <Pressable key={cat} style={[w.catPill, memberCat === cat && w.catPillActive]} onPress={() => setMemberCat(cat)}>
                        <Text style={[w.catPillTxt, memberCat === cat && { color: '#fff' }]}>
                          {cat.charAt(0).toUpperCase() + cat.slice(1)}
                        </Text>
                      </Pressable>
                    ))}
                  </View>

                  <Text style={w.sectionLbl}>¿QUIÉN PUEDE VERLA?</Text>
                  {VIS_OPTIONS.map(v => (
                    <Pressable
                      key={v.key}
                      style={[w.card, { marginBottom: 8, flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12 }, memberVisibility === v.key && { borderColor: '#6D5BD0', borderWidth: 2 }]}
                      onPress={() => setMemberVisibility(v.key as any)}
                    >
                      <Ionicons name={v.icon as any} size={18} color={memberVisibility === v.key ? '#4B3FA6' : '#9D98AD'} />
                      <View style={{ flex: 1 }}>
                        <Text style={{ color: memberVisibility === v.key ? '#2D2A3E' : '#6B6680', fontWeight: '600', fontSize: 13 }}>{v.label}</Text>
                        <Text style={{ color: '#9D98AD', fontSize: 11 }}>{v.desc}</Text>
                      </View>
                      {memberVisibility === v.key && <Ionicons name="checkmark-circle" size={18} color="#6D5BD0" />}
                    </Pressable>
                  ))}

                  {memberVisibility === 'congregation' && (
                    <Pressable
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginVertical: 12 }}
                      onPress={() => setMemberAnonymous(v => !v)}
                    >
                      <View style={{ width: 20, height: 20, borderRadius: 4, borderWidth: 1, borderColor: memberAnonymous ? '#6D5BD0' : '#9D98AD', backgroundColor: memberAnonymous ? '#6D5BD0' : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
                        {memberAnonymous && <Ionicons name="checkmark" size={12} color="#fff" />}
                      </View>
                      <Text style={{ color: '#6B6680', fontSize: 13 }}>Publicar como anónimo</Text>
                    </Pressable>
                  )}

                  <View style={[w.cardRow, { marginBottom: 16, marginTop: 8 }]}>
                    <Text style={[w.sectionLbl, { marginBottom: 0 }]}>¿URGENTE?</Text>
                    <Switch
                      value={memberUrgent}
                      onValueChange={setMemberUrgent}
                      trackColor={{ false: '#1e293b', true: '#6D5BD0' }}
                      thumbColor={memberUrgent ? '#4B3FA6' : '#9D98AD'}
                    />
                  </View>

                  {memberErr ? <Text style={{ color: '#f87171', fontSize: 12, marginBottom: 12 }}>{memberErr}</Text> : null}

                  <Pressable
                    style={[w.victoriaBtn, { backgroundColor: '#6D5BD0' }]}
                    onPress={handleMemberSubmit}
                    disabled={memberSubmitting}
                  >
                    {memberSubmitting
                      ? <ActivityIndicator color="#fff" />
                      : <Text style={[w.victoriaTxt, { color: '#fff' }]}>✨ Consultar sabiduría</Text>}
                  </Pressable>
                </ScrollView>
              ) : (
                <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                  <Ionicons name="heart-outline" size={40} color="#9D98AD" />
                  <Text style={w.detailEmpty}>Agrega una nueva petición</Text>
                </View>
              )}
            </View>
          </View>
        </View>

        {/* Celebration modal — prayer answered */}
        <Modal visible={celebrationVisible} transparent animationType="fade" onRequestClose={() => setCelebrationVisible(false)}>
          <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.75)', justifyContent: 'center', alignItems: 'center', padding: 24 }}>
            <View style={{ backgroundColor: 'rgba(255,255,255,0.72)', borderRadius: 20, padding: 28, width: '100%', maxWidth: 420, borderWidth: 1, borderColor: '#fbbf2444' }}>
              <Text style={{ fontSize: 44, textAlign: 'center', marginBottom: 8 }}>🏆</Text>
              <Text style={{ color: '#C99A3E', fontFamily: 'Georgia, serif', fontSize: 24, fontWeight: '700', textAlign: 'center', marginBottom: 6 }}>
                ¡Gloria a Dios! 🎉
              </Text>
              <Text style={{ color: '#6B6680', fontSize: 14, textAlign: 'center', marginBottom: 20 }}>
                Tu oración sobre {celebrationRequest?.category ?? 'tu petición'} fue concedida
              </Text>

              <Text style={[w.sectionLbl, { marginBottom: 6 }]}>¿QUIERES COMPARTIR CÓMO DIOS RESPONDIÓ? (opcional)</Text>
              <TextInput
                style={[w.noteInput as any, { minHeight: 80, marginBottom: 14 }]}
                placeholder="Escribe tu testimonio…"
                placeholderTextColor="#9D98AD"
                value={testimonyText}
                onChangeText={setTestimonyText}
                multiline
                textAlignVertical="top"
              />

              {testimonyText.trim().length > 0 && (
                <Pressable
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 16 }}
                  onPress={() => setShareTestimony(v => !v)}
                >
                  <View style={{ width: 20, height: 20, borderRadius: 4, borderWidth: 1, borderColor: shareTestimony ? '#fbbf24' : '#9D98AD', backgroundColor: shareTestimony ? '#fbbf24' : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
                    {shareTestimony && <Ionicons name="checkmark" size={12} color="#fff" />}
                  </View>
                  <Text style={{ color: '#6B6680', fontSize: 13, flex: 1 }}>
                    Compartir este testimonio en la Pared de Oración
                  </Text>
                </Pressable>
              )}

              <Pressable
                style={[w.victoriaBtn, { backgroundColor: '#fbbf24', marginBottom: 8 }]}
                onPress={handleSaveTestimony}
                disabled={testimonySaving}
              >
                {testimonySaving
                  ? <ActivityIndicator color="#fff" />
                  : <Text style={[w.victoriaTxt, { color: '#fff' }]}>Guardar</Text>}
              </Pressable>

              <Pressable
                style={{ alignItems: 'center', paddingVertical: 8 }}
                onPress={() => { setCelebrationVisible(false); setCelebrationRequest(null); }}
              >
                <Text style={{ color: '#9D98AD', fontSize: 13 }}>Cerrar</Text>
              </Pressable>
            </View>
          </View>
        </Modal>
      </View>
    );
  }

  return (
    <View style={w.root}>

      {/* ══════════════════ SIDEBAR ══════════════════ */}
      <View style={w.sidebar}>
        <View style={w.sidebarBrand}>
          <Ionicons name="shield" size={22} color="#6D5BD0" />
          <Text style={w.sidebarBrandTxt}>War Room</Text>
        </View>

        <View style={w.pastorRow}>
          <View style={w.pastorAvatar}>
            <Text style={w.pastorAvatarTxt}>{getInitials(currentUserName || 'PR')}</Text>
          </View>
          <View style={{ flex: 1 }}>
            <Text style={w.pastorName}>{currentUserName || 'Pastor'}</Text>
            <Text style={w.pastorSub}>
              {currentUserRole === 'pastor' ? 'Pastor' : currentUserRole === 'intercessor' ? 'Intercesor' : 'Miembro'}
            </Text>
          </View>
        </View>

        <View style={w.sidebarDivider} />

        {WEB_NAV.map(item => {
          const count =
            item.key === 'incoming'  ? stats.active       :
            item.key === 'in_battle' ? stats.battle       :
            item.key === 'victory'   ? stats.victoriasHoy :
            item.key === 'wall'      ? wallPendingCount   : undefined;
          const isActive = activeNav === item.key;
          return (
            <Pressable
              key={item.key}
              style={[w.navItem, isActive && w.navItemActive]}
              onPress={() => {
                setActiveNav(item.key);
                setSelected(null);
                setShowNewForm(false);
                setShowInterForm(false);
                scrollToContent();
              }}
            >
              <Ionicons name={item.icon as any} size={18} color={isActive ? '#4B3FA6' : '#9D98AD'} />
              <Text style={[w.navLabel, isActive && w.navLabelActive]}>{item.label}</Text>
              {count !== undefined && count > 0 && (
                <View style={w.navBadge}><Text style={w.navBadgeTxt}>{count}</Text></View>
              )}
            </Pressable>
          );
        })}

        <View style={{ flex: 1 }} />

        <Pressable style={w.modoHoyRow} onPress={() => setModoHoy(v => !v)}>
          <Ionicons name="today-outline" size={16} color={modoHoy ? '#6D5BD0' : '#9D98AD'} />
          <Text style={[w.modoHoyTxt, modoHoy && { color: '#6D5BD0' }]}>Modo Hoy</Text>
          <View style={[w.toggle, modoHoy && w.toggleOn]}>
            <View style={[w.toggleThumb, modoHoy && w.toggleThumbOn]} />
          </View>
        </Pressable>

        <Pressable style={w.signOutBtn} onPress={() => supabase.auth.signOut()}>
          <Ionicons name="log-out-outline" size={15} color="#9D98AD" />
          <Text style={w.signOutTxt}>Salir</Text>
        </Pressable>
      </View>

      {/* ══════════════════ RIGHT AREA ══════════════════ */}
      <View style={{ flex: 1 }} nativeID="crm-content-anchor">

        {/* Stats bar */}
        {/* Editorial hero — verse of the day */}
        <View style={w.hero}>
          <Text style={w.heroVerse}>"{VERSE_OF_DAY.text}"</Text>
          <Text style={w.heroRef}>{VERSE_OF_DAY.ref}</Text>
        </View>

        {/* Vivid stat blocks */}
        <View style={w.statsBar}>
          {([
            { label: 'Activas',       val: stats.active,       grad: ['#6D5BD0','#8B7FE8'] as const, icon: 'flame' },
            { label: 'Sin asignar',   val: stats.unassigned,   grad: ['#E8846B','#F0997B'] as const, icon: 'alert-circle' },
            { label: 'En batalla',    val: stats.battle,       grad: ['#4A8C7B','#5DCAA5'] as const, icon: 'shield-half' },
            { label: 'Victorias hoy', val: stats.victoriasHoy, grad: ['#C99A3E','#E0B85C'] as const, icon: 'trophy' },
          ] as const).map(card => (
            <View key={card.label} style={[w.statCard, Platform.OS==='web'
              ? ({ backgroundImage: `linear-gradient(145deg, ${card.grad[0]}, ${card.grad[1]})` } as any)
              : { backgroundColor: card.grad[0] }]}>
              <Ionicons name={card.icon as any} size={18} color="rgba(255,255,255,0.9)" />
              <Text style={w.statNum}>{card.val}</Text>
              <Text style={w.statLbl}>{card.label}</Text>
            </View>
          ))}
        </View>

        {/* ══ PARED DE ORACIÓN PANEL ══ */}
        {activeNav === 'wall' ? (
          <View style={w.contentRow}>
            {/* Wall list */}
            <View style={[w.feed, { borderRightWidth: 1, borderRightColor: 'rgba(255,255,255,0.06)' }]}>
              {/* Tabs: Aprobadas / Pendientes */}
              <View style={{ flexDirection: 'row', margin: 16, backgroundColor: 'rgba(255,255,255,0.06)', borderRadius: 12, padding: 4 }}>
                <Pressable
                  style={[{ flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 10 }, wallTab === 'approved' && { backgroundColor: '#6D5BD0' }]}
                  onPress={() => setWallTab('approved')}
                >
                  <Text style={{ color: wallTab === 'approved' ? '#fff' : '#6B6680', fontWeight: '600', fontSize: 14 }}>Aprobadas</Text>
                </Pressable>
                <Pressable
                  style={[{ flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 10, flexDirection: 'row', justifyContent: 'center', gap: 6 }, wallTab === 'pending' && { backgroundColor: '#6D5BD0' }]}
                  onPress={() => setWallTab('pending')}
                >
                  <Text style={{ color: wallTab === 'pending' ? '#fff' : '#6B6680', fontWeight: '600', fontSize: 14 }}>Pendientes</Text>
                  {wallPendingCount > 0 && (
                    <View style={w.navBadge}>
                      <Text style={w.navBadgeTxt}>{wallPendingCount}</Text>
                    </View>
                  )}
                </Pressable>
                <Pressable
                  style={[{ flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 10 }, wallTab === 'victories' && { backgroundColor: '#b45309' }]}
                  onPress={() => setWallTab('victories')}
                >
                  <Text style={{ color: wallTab === 'victories' ? '#fff' : '#6B6680', fontWeight: '600', fontSize: 14 }}>🏆 Victorias</Text>
                </Pressable>
              </View>

              {wallLoading ? (
                <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                  <ActivityIndicator color="#6D5BD0" />
                </View>
              ) : (
                <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 16, gap: 10 }}>
                  {wallTab === 'victories' ? (
                    wallRequests.filter((r: any) => r.status === 'victory').length === 0 ? (
                      <View style={{ paddingTop: 48, alignItems: 'center', gap: 10 }}>
                        <Text style={{ fontSize: 40 }}>🏆</Text>
                        <Text style={{ color: '#9D98AD', fontSize: 14 }}>Aún no hay victorias compartidas</Text>
                      </View>
                    ) : wallRequests.filter((r: any) => r.status === 'victory').map((r: any) => (
                      <View key={r.id} style={[w.card, { borderColor: '#fbbf2444', borderWidth: 1 }]}>
                        <View style={w.cardRow}>
                          <View style={[w.badge, { backgroundColor: '#78350f22', borderColor: '#fbbf2455' }]}>
                            <Text style={[w.badgeTxt, { color: '#fbbf24' }]}>🏆 Victoria</Text>
                          </View>
                          <Text style={w.cardTime}>{timeAgo(r.victory_date ?? r.created_at)}</Text>
                        </View>
                        {!r.anonymous && r.title && (
                          <Text style={{ color: '#6B6680', fontSize: 12, marginBottom: 6 }}>{r.title} {toFlag(r.country_code)}</Text>
                        )}
                        <Text style={w.cardExcerpt}>{r.content}</Text>
                        {r.testimony && (
                          <View style={{ marginTop: 10, backgroundColor: '#78350f15', borderRadius: 10, padding: 12, borderLeftWidth: 3, borderLeftColor: '#fbbf24' }}>
                            <Text style={{ color: '#fbbf24', fontSize: 11, fontWeight: '700', marginBottom: 4 }}>TESTIMONIO</Text>
                            <Text style={{ color: '#d1c5a8', fontSize: 13, fontStyle: 'italic', lineHeight: 19 }}>{r.testimony}</Text>
                          </View>
                        )}
                      </View>
                    ))
                  ) : wallTab === 'approved' ? (
                    wallRequests.filter((r: any) => r.wall_approved).length === 0 ? (
                      <View style={{ paddingTop: 48, alignItems: 'center', gap: 10 }}>
                        <Ionicons name="heart-outline" size={44} color="#1e293b" />
                        <Text style={{ color: '#9D98AD', fontSize: 14 }}>Aún no hay testimonios compartidos</Text>
                      </View>
                    ) : wallRequests.filter((r: any) => r.wall_approved).map((r: any) => (
                      <View key={r.id} style={w.card}>
                        <View style={w.cardRow}>
                          <View style={[w.badge, { backgroundColor: (CAT_COLORS[r.category] ?? '#6D5BD0') + '22', borderColor: (CAT_COLORS[r.category] ?? '#6D5BD0') + '55' }]}>
                            <Text style={[w.badgeTxt, { color: CAT_COLORS[r.category] ?? '#6D5BD0' }]}>
                              {r.category ? r.category.charAt(0).toUpperCase() + r.category.slice(1) : 'Otro'}
                            </Text>
                          </View>
                          <Text style={w.cardTime}>{timeAgo(r.created_at)}</Text>
                        </View>
                        {!r.anonymous && r.title && (
                          <Text style={{ color: '#6B6680', fontSize: 12, marginBottom: 6 }}>{r.title} {toFlag(r.country_code)}</Text>
                        )}
                        <Text style={w.cardExcerpt}>{r.content}</Text>
                        <Pressable
                          style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 12, alignSelf: 'flex-start' as any, backgroundColor: '#EEEAFB', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 6 }}
                          onPress={() => handleWallPray(r.id)}
                        >
                          <Text style={{ fontSize: 14 }}>🙏</Text>
                          <Text style={{ color: '#4B3FA6', fontWeight: '600', fontSize: 13 }}>
                            Orar{(r.pray_count ?? 0) > 0 ? ` (${r.pray_count})` : ''}
                          </Text>
                        </Pressable>
                      </View>
                    ))
                  ) : (
                    wallRequests.filter((r: any) => r.wall_pending && !r.wall_approved).length === 0 ? (
                      <View style={{ paddingTop: 48, alignItems: 'center', gap: 10 }}>
                        <Ionicons name="checkmark-circle-outline" size={44} color="#1e293b" />
                        <Text style={{ color: '#9D98AD', fontSize: 14 }}>No hay peticiones pendientes</Text>
                      </View>
                    ) : wallRequests.filter((r: any) => r.wall_pending && !r.wall_approved).map((r: any) => (
                      <View key={r.id} style={w.card}>
                        <View style={w.cardRow}>
                          <View style={[w.badge, { backgroundColor: (CAT_COLORS[r.category] ?? '#6D5BD0') + '22', borderColor: (CAT_COLORS[r.category] ?? '#6D5BD0') + '55' }]}>
                            <Text style={[w.badgeTxt, { color: CAT_COLORS[r.category] ?? '#6D5BD0' }]}>
                              {r.category ? r.category.charAt(0).toUpperCase() + r.category.slice(1) : 'Otro'}
                            </Text>
                          </View>
                          {r.anonymous && (
                            <View style={[w.badge, { backgroundColor: '#9D98AD22', borderColor: '#9D98AD55' }]}>
                              <Text style={[w.badgeTxt, { color: '#6B6680' }]}>Anónimo</Text>
                            </View>
                          )}
                          <Text style={w.cardTime}>{timeAgo(r.created_at)}</Text>
                        </View>
                        {!r.anonymous && r.user_id && (() => {
                          const rp = profileCache[r.user_id];
                          if (!rp) return null;
                          const hasName = rp.full_name && rp.full_name.trim() && !rp.full_name.includes('@');
                          return (
                            <View style={{ marginBottom: 8 }}>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                                <View style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: '#EEEAFB', alignItems: 'center', justifyContent: 'center' }}>
                                  <Text style={{ color: '#4B3FA6', fontWeight: '700', fontSize: 11 }}>{getInitials(hasName ? rp.full_name : '?')}</Text>
                                </View>
                                <Text style={{ color: '#fff', fontWeight: '700', fontSize: 13 }}>
                                  {hasName ? rp.full_name : 'Miembro sin perfil completo'}
                                </Text>
                              </View>
                              {(rp.city || rp.country) && (
                                <Text style={{ color: '#6B6680', fontSize: 11, marginBottom: 2 }}>📍 {[rp.city, rp.country].filter(Boolean).join(', ')}</Text>
                              )}
                              {rp.church && (
                                <Text style={{ color: '#6B6680', fontSize: 11, marginBottom: 2 }}>⛪ {rp.church}</Text>
                              )}
                              {rp.phone && (
                                <Pressable onPress={() => Linking.openURL(`https://wa.me/${rp.phone.replace(/[^0-9]/g, '')}`)}>
                                  <Text style={{ color: '#4ade80', fontSize: 11, marginBottom: 2 }}>📱 {rp.phone}</Text>
                                </Pressable>
                              )}
                            </View>
                          );
                        })()}
                        {!r.anonymous && r.title && (
                          <Text style={{ color: '#6B6680', fontSize: 12, marginBottom: 6 }}>{r.title} {toFlag(r.country_code)}</Text>
                        )}
                        <Text style={w.cardExcerpt}>{r.content}</Text>
                        <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
                          <Pressable
                            style={{ flex: 1, backgroundColor: '#14532d22', borderWidth: 1, borderColor: '#4ade8044', borderRadius: 8, height: 36, alignItems: 'center', justifyContent: 'center' }}
                            onPress={() => handleWallApprove(r.id)}
                          >
                            <Text style={{ color: '#4ade80', fontWeight: '600', fontSize: 13 }}>✓ Aprobar</Text>
                          </Pressable>
                          <Pressable
                            style={{ flex: 1, backgroundColor: '#7f1d1d22', borderWidth: 1, borderColor: '#f8717144', borderRadius: 8, height: 36, alignItems: 'center', justifyContent: 'center' }}
                            onPress={() => handleWallReject(r.id)}
                          >
                            <Text style={{ color: '#f87171', fontWeight: '600', fontSize: 13 }}>✕ Rechazar</Text>
                          </Pressable>
                        </View>
                      </View>
                    ))
                  )}
                </ScrollView>
              )}
            </View>

            {/* Wall stats */}
            <View style={w.detail}>
              <View style={{ padding: 24 }}>
                <Text style={w.detailName}>Pared de Oración</Text>
                <Text style={{ color: '#9D98AD', fontSize: 13, marginTop: 4, marginBottom: 24 }}>
                  Peticiones públicas de la congregación
                </Text>
                {[
                  { label: 'Aprobadas',     val: wallRequests.filter((r: any) => r.wall_approved).length,                     grad: ['#4A8C7B','#5DCAA5'] as const },
                  { label: 'Pendientes',    val: wallRequests.filter((r: any) => r.wall_pending && !r.wall_approved).length,   grad: ['#C99A3E','#E0B85C'] as const },
                  { label: 'Total oraciones', val: wallRequests.reduce((s: number, r: any) => s + (r.pray_count ?? 0), 0), grad: ['#6D5BD0','#8B7FE8'] as const },
                ].map(stat => (
                  <View key={stat.label} style={[w.statCard, { marginBottom: 10 }, Platform.OS==='web'
                    ? ({ backgroundImage: `linear-gradient(145deg, ${stat.grad[0]}, ${stat.grad[1]})` } as any)
                    : { backgroundColor: stat.grad[0] }]}>
                    <Text style={w.statNum}>{stat.val}</Text>
                    <Text style={w.statLbl}>{stat.label}</Text>
                  </View>
                ))}
              </View>
            </View>
          </View>

        ) : activeNav === 'intercesores' ? (
          <View style={w.contentRow}>
            {/* Member directory */}
            <View style={[w.feed, { borderRightWidth: 1, borderRightColor: 'rgba(255,255,255,0.06)' }]}>
              <View style={[w.feedTopBar, { flexDirection: 'column', alignItems: 'stretch', gap: 10 }]}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <Text style={{ color: '#2D2A3E', fontSize: 18, fontWeight: '700', flex: 1 }}>Miembros del Ministerio</Text>
                  {memberDirectory.length > 0 && (
                    <View style={[w.badge, { backgroundColor: '#EEEAFB', borderColor: '#6D5BD055' }]}>
                      <Text style={[w.badgeTxt, { color: '#4B3FA6' }]}>{memberDirectory.length}</Text>
                    </View>
                  )}
                  <Pressable style={w.newBtn} onPress={() => setShowInterForm(true)}>
                    <Ionicons name="add" size={16} color="#fff" />
                    <Text style={w.newBtnTxt}>Agregar Intercesor</Text>
                  </Pressable>
                </View>
                <TextInput
                  style={[w.formInput as any, { width: '100%' as any }]}
                  placeholder="Buscar por nombre…"
                  placeholderTextColor="#9D98AD"
                  value={memberSearch}
                  onChangeText={setMemberSearch}
                />
              </View>
              {memberDirLoading ? (
                <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                  <ActivityIndicator color="#6D5BD0" />
                </View>
              ) : (
                <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 10 }}>
                  {memberDirectory.length === 0 ? (
                    <View style={{ paddingTop: 48, alignItems: 'center', gap: 10 }}>
                      <Ionicons name="people-outline" size={44} color="#1e293b" />
                      <Text style={{ color: '#9D98AD', fontSize: 14, textAlign: 'center', paddingHorizontal: 32 }}>
                        Aún no hay miembros conectados a tu ministerio. Comparte tu código desde Ajustes.
                      </Text>
                    </View>
                  ) : (() => {
                    const ROLE_OPTIONS = ['user', 'intercessor', 'pastor'] as const;
                    type RoleKey = typeof ROLE_OPTIONS[number];
                    const roleMeta: Record<RoleKey, { label: string; color: string; bg: string }> = {
                      pastor:      { label: 'Pastor',    color: '#4B3FA6', bg: 'rgba(124,58,237,0.2)'  },
                      intercessor: { label: 'Intercesor',color: '#2dd4bf', bg: 'rgba(20,184,166,0.2)'  },
                      user:        { label: 'Miembro',   color: '#6B6680', bg: 'rgba(100,116,139,0.2)' },
                    };
                    const filtered = memberDirectory.filter((p: any) =>
                      !memberSearch.trim() || (p.full_name ?? '').toLowerCase().includes(memberSearch.trim().toLowerCase())
                    );
                    return filtered.map((p: any) => {
                      const meta = roleMeta[(p.role as RoleKey) ?? 'user'] ?? roleMeta.user;
                      const isUpdating = roleUpdating === p.id;
                      return (
                        <View key={p.id} style={{ backgroundColor: 'rgba(255,255,255,0.72)', borderRadius: 8, padding: 14, marginBottom: 6, flexDirection: 'row', alignItems: 'flex-start', gap: 14 }}>
                          <View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: '#EEEAFB', alignItems: 'center', justifyContent: 'center' }}>
                            <Text style={{ color: '#4B3FA6', fontWeight: '700', fontSize: 14 }}>{getInitials(p.full_name ?? '?')}</Text>
                          </View>
                          <View style={{ flex: 1 }}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4, flexWrap: 'wrap' as any }}>
                              <Text style={{ color: '#2D2A3E', fontWeight: '700', fontSize: 14 }}>{p.full_name ?? 'Sin nombre'}</Text>
                              <View style={[w.badge, { backgroundColor: meta.bg, borderColor: meta.color + '55' }]}>
                                <Text style={[w.badgeTxt, { color: meta.color }]}>{meta.label}</Text>
                              </View>
                            </View>
                            {(p.city || p.country) && (
                              <Text style={{ color: '#6B6680', fontSize: 12, marginBottom: 2 }}>📍 {[p.city, p.country].filter(Boolean).join(', ')}</Text>
                            )}
                            {p.church && (
                              <Text style={{ color: '#6B6680', fontSize: 12, marginBottom: 2 }}>⛪ {p.church}</Text>
                            )}
                            {p.phone && (
                              <Pressable onPress={() => Linking.openURL(`https://wa.me/${p.phone.replace(/[^0-9]/g, '')}`)}>
                                <Text style={{ color: '#4ade80', fontSize: 12, marginBottom: 2 }}>📱 {p.phone}</Text>
                              </Pressable>
                            )}
                            {p.joined_at && (
                              <Text style={{ color: '#9D98AD', fontSize: 11, marginTop: 2 }}>Se unió hace {timeAgo(p.joined_at)}</Text>
                            )}
                          </View>
                          {isUpdating ? (
                            <ActivityIndicator color="#6D5BD0" size="small" />
                          ) : (
                            <View style={{ flexDirection: 'row', gap: 4, flexWrap: 'wrap' as any, maxWidth: 140, justifyContent: 'flex-end' }}>
                              {ROLE_OPTIONS.filter(r => r !== p.role).map(r => (
                                <Pressable
                                  key={r}
                                  style={[w.catPill, { paddingHorizontal: 8, paddingVertical: 4 }]}
                                  onPress={() => handleRoleChange(p.id, r)}
                                >
                                  <Text style={[w.catPillTxt, { fontSize: 11 }]}>{roleMeta[r].label}</Text>
                                </Pressable>
                              ))}
                            </View>
                          )}
                        </View>
                      );
                    });
                  })()}
                </ScrollView>
              )}
            </View>

            {/* Add intercessor form */}
            <View style={w.detail}>
              {showInterForm ? (
                <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 40 }}>
                  <View style={[w.cardRow, { marginBottom: 20 }]}>
                    <Text style={w.detailName}>Nuevo Intercesor</Text>
                    <Pressable onPress={() => setShowInterForm(false)}>
                      <Ionicons name="close" size={20} color="#9D98AD" />
                    </Pressable>
                  </View>

                  <Text style={w.sectionLbl}>NOMBRE COMPLETO</Text>
                  <TextInput
                    style={[w.formInput as any, { marginBottom: 16 }]}
                    placeholder="Ej. Carlos Pérez"
                    placeholderTextColor="#9D98AD"
                    value={interName}
                    onChangeText={setInterName}
                  />

                  <Text style={w.sectionLbl}>EMAIL</Text>
                  <TextInput
                    style={[w.formInput as any, { marginBottom: 16 }]}
                    placeholder="correo@ejemplo.com"
                    placeholderTextColor="#9D98AD"
                    value={interEmail}
                    onChangeText={setInterEmail}
                    autoCapitalize="none"
                    keyboardType="email-address"
                  />

                  <Text style={w.sectionLbl}>TELÉFONO WHATSAPP</Text>
                  <TextInput
                    style={[w.formInput as any, { marginBottom: 16 }]}
                    placeholder="+1 786…"
                    placeholderTextColor="#9D98AD"
                    value={interPhone}
                    onChangeText={setInterPhone}
                    keyboardType="phone-pad"
                  />

                  <Text style={w.sectionLbl}>PAÍS</Text>
                  <TextInput
                    style={[w.formInput as any, { marginBottom: 16 }]}
                    placeholder="CO, MX, PE…"
                    placeholderTextColor="#9D98AD"
                    value={interCountry}
                    onChangeText={t => setInterCountry(t.toUpperCase().slice(0, 2))}
                    maxLength={2}
                    autoCapitalize="characters"
                  />

                  <Text style={w.sectionLbl}>NOTA</Text>
                  <TextInput
                    style={[w.noteInput as any, { marginBottom: 16 }]}
                    placeholder="Especialidad o disponibilidad…"
                    placeholderTextColor="#9D98AD"
                    value={interNota}
                    onChangeText={setInterNota}
                    multiline
                    textAlignVertical="top"
                  />

                  {interErr ? <Text style={{ color: '#f87171', fontSize: 12, marginBottom: 12 }}>{interErr}</Text> : null}

                  <Pressable
                    style={[w.victoriaBtn, { backgroundColor: '#6D5BD0' }]}
                    onPress={handleAddIntercessor}
                    disabled={interSubmitting}
                  >
                    {interSubmitting
                      ? <ActivityIndicator color="#fff" />
                      : <Text style={[w.victoriaTxt, { color: '#fff' }]}>Agregar al equipo</Text>}
                  </Pressable>
                </ScrollView>
              ) : (
                <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                  <Ionicons name="people-outline" size={40} color="#9D98AD" />
                  <Text style={w.detailEmpty}>Agrega un intercesor</Text>
                </View>
              )}
            </View>
          </View>

        ) : activeNav === 'ajustes' ? (
          /* ══ AJUSTES — GESTIÓN DE USUARIOS ══ */
          <View style={w.contentRow}>
            <View style={[w.feed, { borderRightWidth: 0 }]}>
              <View style={w.feedTopBar}>
                <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <Text style={{ color: '#2D2A3E', fontSize: 18, fontWeight: '700' }}>Gestión de usuarios</Text>
                  {allProfiles.length > 0 && (
                    <View style={[w.badge, { backgroundColor: 'rgba(124,58,237,0.2)', borderColor: 'rgba(124,58,237,0.4)' }]}>
                      <Text style={[w.badgeTxt, { color: '#4B3FA6' }]}>{allProfiles.length}</Text>
                    </View>
                  )}
                </View>
                <Pressable
                  style={{ padding: 8 }}
                  onPress={() => {
                    setProfilesLoading(true);
                    supabase.from('profiles')
                      .select('id, full_name, role, church, country, phone, city')
                      .order('created_at', { ascending: true })
                      .limit(500)
                      .then(({ data, error }) => {
                        if (!error) setAllProfiles(data ?? []);
                        setProfilesLoading(false);
                      });
                  }}
                >
                  <Ionicons name="refresh-outline" size={18} color="#9D98AD" />
                </Pressable>
              </View>

              {profilesLoading ? (
                <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                  <ActivityIndicator color="#6D5BD0" />
                </View>
              ) : (
                <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 6 }}>
                  {/* Ministry code section */}
                  <View style={[w.card, { padding: 16, marginBottom: 12, alignItems: 'center' }]}>
                    <Text style={{ color: '#2D2A3E', fontWeight: '700', fontSize: 15, marginBottom: 12, alignSelf: 'flex-start' as any }}>⛪ Código de tu ministerio:</Text>
                    {ministryInvite ? (
                      <Text style={{ color: '#4B3FA6', fontSize: 32, fontFamily: Platform.OS === 'web' ? 'monospace' : 'Courier', fontWeight: '700', letterSpacing: 6, marginBottom: 8 }} selectable>
                        {ministryInvite.code}
                      </Text>
                    ) : (
                      <ActivityIndicator color="#6D5BD0" style={{ marginVertical: 12 }} />
                    )}
                    <Text style={{ color: '#9D98AD', fontSize: 12, marginBottom: 14 }}>
                      Comparte este código con tu congregación
                    </Text>
                    <Pressable
                      style={{ borderWidth: 1, borderColor: '#9D98AD', borderRadius: 10, paddingVertical: 8, paddingHorizontal: 18 }}
                      disabled={ministryInviteLoading}
                      onPress={handleGenerateMinistryInvite}
                    >
                      {ministryInviteLoading
                        ? <ActivityIndicator size="small" color="#4B3FA6" />
                        : <Text style={{ color: '#6B6680', fontSize: 13 }}>Generar nuevo código</Text>}
                    </Pressable>
                  </View>

                  {allProfiles.length === 0 && (
                    <View style={{ paddingTop: 48, alignItems: 'center', gap: 10 }}>
                      <Ionicons name="people-outline" size={44} color="#1e293b" />
                      <Text style={{ color: '#9D98AD', fontSize: 14 }}>Sin perfiles registrados</Text>
                    </View>
                  )}
                  {allProfiles.map((p: any) => {
                    const ROLE_OPTIONS = ['user', 'intercessor', 'pastor'] as const;
                    type RoleKey = typeof ROLE_OPTIONS[number];
                    const roleMeta: Record<RoleKey, { label: string; color: string; bg: string }> = {
                      pastor:      { label: 'Pastor',    color: '#4B3FA6', bg: 'rgba(124,58,237,0.2)'  },
                      intercessor: { label: 'Intercesor',color: '#2dd4bf', bg: 'rgba(20,184,166,0.2)'  },
                      user:        { label: 'Miembro',   color: '#6B6680', bg: 'rgba(100,116,139,0.2)' },
                    };
                    const meta = roleMeta[(p.role as RoleKey) ?? 'user'] ?? roleMeta.user;
                    const isUpdating = roleUpdating === p.id;
                    return (
                      <View
                        key={p.id}
                        style={{ backgroundColor: 'rgba(255,255,255,0.72)', borderRadius: 8, padding: 12, marginBottom: 6, flexDirection: 'row', alignItems: 'center', gap: 12 }}
                      >
                        {/* Avatar */}
                        <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: '#EEEAFB', alignItems: 'center', justifyContent: 'center' }}>
                          <Text style={{ color: '#4B3FA6', fontWeight: '700', fontSize: 13 }}>
                            {getInitials(p.full_name ?? '?')}
                          </Text>
                        </View>

                        {/* Name + church */}
                        <View style={{ flex: 1 }}>
                          <Text style={{ color: '#2D2A3E', fontWeight: '700', fontSize: 14 }}>
                            {p.full_name ?? 'Sin nombre'}
                          </Text>
                          {p.church ? (
                            <Text style={{ color: '#6B6680', fontSize: 12, marginTop: 1 }}>{p.church}</Text>
                          ) : null}
                          {(p.city || p.phone) ? (
                            <Text style={{ color: '#6B6680', fontSize: 12, marginTop: 1 }}>
                              {[p.city, p.phone].filter(Boolean).join(' · ')}
                            </Text>
                          ) : null}
                        </View>

                        {/* Current role badge */}
                        <View style={[w.badge, { backgroundColor: meta.bg, borderColor: meta.color + '55' }]}>
                          <Text style={[w.badgeTxt, { color: meta.color }]}>{meta.label}</Text>
                        </View>

                        {/* Role change buttons — only show OTHER roles */}
                        {isUpdating ? (
                          <ActivityIndicator color="#6D5BD0" size="small" />
                        ) : (
                          <View style={{ flexDirection: 'row', gap: 4 }}>
                            {ROLE_OPTIONS.filter(r => r !== p.role).map(r => (
                              <Pressable
                                key={r}
                                style={[w.catPill, { paddingHorizontal: 8, paddingVertical: 4 }]}
                                onPress={() => handleRoleChange(p.id, r)}
                              >
                                <Text style={[w.catPillTxt, { fontSize: 11 }]}>
                                  {roleMeta[r].label}
                                </Text>
                              </Pressable>
                            ))}
                          </View>
                        )}
                      </View>
                    );
                  })}
                </ScrollView>
              )}
            </View>
          </View>

        ) : activeNav === 'stats' ? (
          /* ══ ANALYTICS PANEL ══ */
          analyticsLoading ? (
            <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
              <ActivityIndicator color="#6D5BD0" size="large" />
              <Text style={{ color: '#9D98AD', marginTop: 12 }}>Calculando estadísticas…</Text>
            </View>
          ) : (() => {
            // ── Empty state — no data yet ──
            if (analyticsData.length === 0) {
              return (
                <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 32 }}>
                  <Ionicons name="bar-chart-outline" size={48} color="#1e293b" />
                  <Text style={{ color: '#9D98AD', fontSize: 14, textAlign: 'center', maxWidth: 380, marginTop: 14, lineHeight: 21 }}>
                    Aún no hay suficientes datos para mostrar estadísticas. Las gráficas aparecerán cuando tu congregación comience a compartir peticiones.
                  </Text>
                </View>
              );
            }
            // ── Compute analytics client-side ──
            const total = analyticsData.length;
            const victories = analyticsData.filter(r => r.status === 'victory').length;
            const victoryRate = total > 0 ? Math.round((victories / total) * 100) : 0;

            const battleItems = analyticsData.filter(r => r.status === 'victory' && r.victory_date && r.created_at);
            const avgDays = battleItems.length > 0
              ? (battleItems.reduce((sum, r) => sum + (new Date(r.victory_date).getTime() - new Date(r.created_at).getTime()) / 86400000, 0) / battleItems.length).toFixed(1)
              : '—';

            const countriesSet = new Set(analyticsData.map(r => r.country_code).filter(Boolean));

            const groupBy = (arr: any[], key: string): Record<string, number> =>
              arr.reduce((acc, item) => { const k = item[key] ?? 'otro'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});

            const byCategory = groupBy(analyticsData, 'category');
            const byCountry  = groupBy(analyticsData, 'country_code');
            const byAssigned = groupBy(analyticsData.filter(r => r.assigned_to), 'assigned_to');

            const maxCat = Math.max(1, ...Object.values(byCategory) as number[]);

            const sortedCountries = Object.entries(byCountry)
              .filter(([k]) => k && k !== 'null')
              .sort((a, b) => (b[1] as number) - (a[1] as number))
              .slice(0, 10);
            const maxCountry = Math.max(1, ...(sortedCountries.map(([, v]) => v) as number[]));

            const profileMap: Record<string, string> = {};
            analyticsProfiles.forEach((p: any) => { profileMap[p.id] = p.full_name ?? p.id.slice(0, 8); });

            const topIntercessors = Object.entries(byAssigned)
              .sort((a, b) => (b[1] as number) - (a[1] as number))
              .slice(0, 5)
              .map(([id, cnt]) => ({ name: profileMap[id] ?? id.slice(0, 8), count: cnt as number }));

            const recentVictories = analyticsData
              .filter(r => r.status === 'victory' && r.victory_date)
              .sort((a, b) => new Date(b.victory_date).getTime() - new Date(a.victory_date).getTime())
              .slice(0, 5);

            // 8-week timeline
            const now = new Date();
            const weeks = Array.from({ length: 8 }, (_, i) => {
              const d = new Date(now);
              d.setDate(d.getDate() - 7 * (7 - i));
              d.setHours(0, 0, 0, 0);
              d.setDate(d.getDate() - d.getDay());
              return d;
            });
            const weekBuckets = weeks.map(wStart => {
              const wEnd = new Date(wStart); wEnd.setDate(wStart.getDate() + 7);
              const rows = analyticsData.filter(r => { const t = new Date(r.created_at).getTime(); return t >= wStart.getTime() && t < wEnd.getTime(); });
              return {
                label: `${wStart.getDate()}/${wStart.getMonth() + 1}`,
                total: rows.length,
                victory: rows.filter(r => r.status === 'victory').length,
              };
            });
            const maxWeek = Math.max(1, ...weekBuckets.map(w => w.total));

            return (
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 20, gap: 16 }}>
                <Text style={{ color: '#2D2A3E', fontSize: 20, fontWeight: '700', marginBottom: 4 }}>Estadísticas del Ministerio</Text>

                {/* ROW 1 — Metric cards */}
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  {[
                    { label: 'Total peticiones',    val: String(total),             grad: ['#6D5BD0','#8B7FE8'] as const },
                    { label: 'Tasa de victoria',    val: `${victoryRate}%`,         grad: ['#4A8C7B','#5DCAA5'] as const },
                    { label: 'Promedio en batalla', val: `${avgDays}d`,             grad: ['#3B7BB8','#5DA0DD'] as const },
                    { label: 'Países alcanzados',   val: String(countriesSet.size), grad: ['#C99A3E','#E0B85C'] as const },
                  ].map(m => (
                    <View key={m.label} style={[w.statCard, { flex: 1 }, Platform.OS==='web'
                      ? ({ backgroundImage: `linear-gradient(145deg, ${m.grad[0]}, ${m.grad[1]})` } as any)
                      : { backgroundColor: m.grad[0] }]}>
                      <Text style={w.statNum}>{m.val}</Text>
                      <Text style={w.statLbl}>{m.label}</Text>
                    </View>
                  ))}
                </View>

                {/* ROW 2 — Category bars + Country list */}
                <View style={{ flexDirection: 'row', gap: 12 }}>
                  {/* Category bar chart */}
                  <View style={[w.card, { flex: 1, padding: 20 }]}>
                    <Text style={{ color: '#2D2A3E', fontWeight: '700', fontSize: 15, marginBottom: 16 }}>Por categoría</Text>
                    {NEW_CATS.map(cat => {
                      const cnt = byCategory[cat] ?? 0;
                      const pct = cnt / maxCat;
                      return (
                        <View key={cat} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 }}>
                          <Text style={{ color: '#6B6680', fontSize: 12, width: 72 }}>
                            {cat.charAt(0).toUpperCase() + cat.slice(1)}
                          </Text>
                          <View style={{ flex: 1, backgroundColor: '#EEEAFB', borderRadius: 4, height: 28, overflow: 'hidden' }}>
                            <View style={{ width: `${Math.max(pct * 100, cnt > 0 ? 4 : 0)}%` as any, backgroundColor: CAT_COLORS[cat] ?? '#6D5BD0', height: 28, borderRadius: 4 }} />
                          </View>
                          <Text style={{ color: '#6B6680', fontSize: 13, width: 28, textAlign: 'right' }}>{cnt}</Text>
                        </View>
                      );
                    })}
                  </View>

                  {/* Country list */}
                  <View style={[w.card, { flex: 1, padding: 20 }]}>
                    <Text style={{ color: '#2D2A3E', fontWeight: '700', fontSize: 15, marginBottom: 16 }}>Países alcanzados</Text>
                    {sortedCountries.length === 0 && (
                      <Text style={{ color: '#9D98AD', fontSize: 13 }}>Sin datos de país</Text>
                    )}
                    {sortedCountries.map(([code, cnt]) => (
                      <View key={code} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                        <Text style={{ fontSize: 18, width: 28 }}>{toFlag(code)}</Text>
                        <Text style={{ color: '#6B6680', fontSize: 12, width: 30 }}>{code}</Text>
                        <View style={{ flex: 1, backgroundColor: '#EEEAFB', borderRadius: 4, height: 20, overflow: 'hidden' }}>
                          <View style={{ width: `${((cnt as number) / maxCountry) * 100}%` as any, backgroundColor: '#3b82f6', height: 20, borderRadius: 4 }} />
                        </View>
                        <Text style={{ color: '#6B6680', fontSize: 12, width: 24, textAlign: 'right' }}>{cnt as number}</Text>
                      </View>
                    ))}
                  </View>
                </View>

                {/* ROW 3 — 8-week timeline */}
                <View style={[w.card, { padding: 20 }]}>
                  <Text style={{ color: '#2D2A3E', fontWeight: '700', fontSize: 15, marginBottom: 20 }}>Últimas 8 semanas</Text>
                  <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 6, height: 100 }}>
                    {weekBuckets.map((wk, i) => {
                      const barH = Math.max(4, (wk.total / maxWeek) * 80);
                      const vicH = wk.total > 0 ? (wk.victory / wk.total) * barH : 0;
                      return (
                        <View key={i} style={{ flex: 1, alignItems: 'center', gap: 4 }}>
                          {wk.total > 0 && (
                            <Text style={{ color: '#9D98AD', fontSize: 10 }}>{wk.total}</Text>
                          )}
                          <View style={{ width: '100%', height: barH, borderRadius: 4, overflow: 'hidden', backgroundColor: '#EEEAFB' }}>
                            <View style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: vicH, backgroundColor: '#f59e0b', borderRadius: 4 }} />
                            <View style={{ position: 'absolute', bottom: vicH, left: 0, right: 0, height: barH - vicH, backgroundColor: '#6D5BD0', borderTopLeftRadius: 4, borderTopRightRadius: 4 }} />
                          </View>
                          <Text style={{ color: '#9D98AD', fontSize: 9 }}>{wk.label}</Text>
                        </View>
                      );
                    })}
                  </View>
                  <View style={{ flexDirection: 'row', gap: 16, marginTop: 12 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: '#6D5BD0' }} />
                      <Text style={{ color: '#9D98AD', fontSize: 11 }}>Peticiones</Text>
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: '#f59e0b' }} />
                      <Text style={{ color: '#9D98AD', fontSize: 11 }}>Victorias</Text>
                    </View>
                  </View>
                </View>

                {/* ROW 4 — Intercessors + Recent victories */}
                <View style={{ flexDirection: 'row', gap: 12 }}>
                  {/* Top intercessors */}
                  <View style={[w.card, { flex: 1, padding: 20 }]}>
                    <Text style={{ color: '#2D2A3E', fontWeight: '700', fontSize: 15, marginBottom: 16 }}>Intercesores activos</Text>
                    {topIntercessors.length === 0 && (
                      <Text style={{ color: '#9D98AD', fontSize: 13 }}>Sin asignaciones aún</Text>
                    )}
                    {topIntercessors.map((inter, i) => (
                      <View key={i} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 }}>
                        <View style={[w.assignedAvatarBig, { width: 36, height: 36, borderRadius: 18 }]}>
                          <Text style={[w.assignedAvatarTxt, { fontSize: 12 }]}>{getInitials(inter.name)}</Text>
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={{ color: '#2D2A3E', fontWeight: '600', fontSize: 13 }}>{inter.name}</Text>
                          <Text style={{ color: '#9D98AD', fontSize: 11, marginTop: 1 }}>{inter.count} peticiones asignadas</Text>
                        </View>
                        <View style={[w.badge, { backgroundColor: '#14532d22', borderColor: '#4ade8044' }]}>
                          <Text style={[w.badgeTxt, { color: '#4ade80' }]}>activo</Text>
                        </View>
                      </View>
                    ))}
                  </View>

                  {/* Recent victories */}
                  <View style={[w.card, { flex: 1, padding: 20 }]}>
                    <Text style={{ color: '#2D2A3E', fontWeight: '700', fontSize: 15, marginBottom: 16 }}>🏆 Victorias recientes</Text>
                    {recentVictories.length === 0 && (
                      <Text style={{ color: '#9D98AD', fontSize: 13 }}>Sin victorias registradas aún</Text>
                    )}
                    {recentVictories.map((r, i) => {
                      const days = r.created_at
                        ? Math.round((new Date(r.victory_date).getTime() - new Date(r.created_at).getTime()) / 86400000)
                        : null;
                      return (
                        <View key={i} style={{ borderWidth: 1, borderColor: '#fbbf2444', borderRadius: 10, padding: 10, marginBottom: 8 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                            <Text style={{ fontSize: 14 }}>🏆</Text>
                            <View style={[w.badge, { backgroundColor: (CAT_COLORS[r.category] ?? '#6D5BD0') + '22', borderColor: (CAT_COLORS[r.category] ?? '#6D5BD0') + '55' }]}>
                              <Text style={[w.badgeTxt, { color: CAT_COLORS[r.category] ?? '#6D5BD0' }]}>
                                {r.category ? r.category.charAt(0).toUpperCase() + r.category.slice(1) : 'Otro'}
                              </Text>
                            </View>
                            {days !== null && (
                              <Text style={{ color: '#fbbf24', fontSize: 11, marginLeft: 'auto' as any }}>{days}d en batalla</Text>
                            )}
                          </View>
                        </View>
                      );
                    })}
                  </View>
                </View>

                {/* ROW 5 — Sermon AI suggestion */}
                <View style={[w.card, { padding: 20 }]}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
                    <Text style={{ color: '#2D2A3E', fontWeight: '700', fontSize: 15 }}>✨ Sugerencia de Sermón IA</Text>
                    <Pressable
                      style={({ pressed }) => [w.aiBtn, pressed && { opacity: 0.8 }, sermonLoading && { opacity: 0.6 }]}
                      disabled={sermonLoading || analyticsLoading}
                      onPress={() => {
                        const totalReqs = analyticsData.length;
                        const victoryReqs = analyticsData.filter((r: any) => r.status === 'victory').length;
                        const urgentReqs = analyticsData.filter((r: any) => r.urgent).length;
                        const topCat = Object.entries(
                          analyticsData.reduce((acc: any, r: any) => { if (r.category) acc[r.category] = (acc[r.category] ?? 0) + 1; return acc; }, {})
                        ).sort((a: any, b: any) => (b[1] as number) - (a[1] as number))[0]?.[0] ?? 'otro';
                        const ctx = `Congregación con ${totalReqs} peticiones. Victorias: ${victoryReqs}. Peticiones urgentes: ${urgentReqs}. Necesidad predominante: ${topCat}.`;
                        setSermonLoading(true);
                        setSermonSuggestion(null);
                        getSermonSuggestion(ctx).then(s => { setSermonSuggestion(s); setSermonLoading(false); });
                      }}
                    >
                      {sermonLoading
                        ? <ActivityIndicator size="small" color="#4B3FA6" />
                        : <Text style={w.aiBtnTxt}>Generar</Text>}
                    </Pressable>
                  </View>
                  {!sermonSuggestion && !sermonLoading && (
                    <Text style={{ color: '#9D98AD', fontSize: 13 }}>Presiona "Generar" para obtener una sugerencia de sermón basada en las necesidades actuales del rebaño.</Text>
                  )}
                  {sermonLoading && (
                    <View style={{ alignItems: 'center', paddingVertical: 20 }}>
                      <ActivityIndicator color="#6D5BD0" />
                      <Text style={{ color: '#9D98AD', fontSize: 13, marginTop: 8 }}>Preparando sugerencia pastoral…</Text>
                    </View>
                  )}
                  {sermonSuggestion && !sermonLoading && (
                    <View style={w.aiCard}>
                      <Text style={{ color: '#4B3FA6', fontWeight: '700', fontSize: 16, marginBottom: 6 }}>{sermonSuggestion.title}</Text>
                      <Text style={{ color: '#6D5BD0', fontSize: 12, fontStyle: 'italic', marginBottom: 10 }}>{sermonSuggestion.verseRef}</Text>
                      <Text style={{ color: '#cbd5e1', fontSize: 13, marginBottom: 14, lineHeight: 20 }}>"{sermonSuggestion.verse}"</Text>
                      <Text style={{ color: '#6B6680', fontWeight: '600', fontSize: 12, marginBottom: 8 }}>BOSQUEJO</Text>
                      {sermonSuggestion.outline.map((point, i) => (
                        <View key={i} style={{ flexDirection: 'row', gap: 8, marginBottom: 6 }}>
                          <Text style={{ color: '#6D5BD0', fontWeight: '700', fontSize: 13 }}>{i + 1}.</Text>
                          <Text style={{ color: '#cbd5e1', fontSize: 13, flex: 1 }}>{point}</Text>
                        </View>
                      ))}
                      <View style={{ borderTopWidth: 1, borderTopColor: 'rgba(124,58,237,0.2)', marginTop: 10, paddingTop: 10 }}>
                        <Text style={{ color: '#4B3FA6', fontSize: 12, fontStyle: 'italic' }}>{sermonSuggestion.encouragement}</Text>
                      </View>
                    </View>
                  )}
                </View>

                {/* ROW 6 — Flock insight (auto-generated) */}
                <View style={[w.card, { padding: 20 }]}>
                  <Text style={{ color: '#2D2A3E', fontWeight: '700', fontSize: 15, marginBottom: 12 }}>🕊️ Perspectiva Pastoral del Rebaño</Text>
                  {flockInsightLoading && (
                    <View style={{ alignItems: 'center', paddingVertical: 16 }}>
                      <ActivityIndicator color="#6D5BD0" />
                      <Text style={{ color: '#9D98AD', fontSize: 13, marginTop: 8 }}>Analizando el estado espiritual…</Text>
                    </View>
                  )}
                  {!flockInsight && !flockInsightLoading && analyticsData.length === 0 && (
                    <Text style={{ color: '#9D98AD', fontSize: 13 }}>Sin datos suficientes para generar una perspectiva.</Text>
                  )}
                  {flockInsight && !flockInsightLoading && (
                    <View style={w.aiCard}>
                      <Text style={{ color: '#2D2A3E', fontSize: 14, lineHeight: 22, marginBottom: 14 }}>{flockInsight.insight}</Text>
                      <View style={{ borderLeftWidth: 3, borderLeftColor: '#6D5BD0', paddingLeft: 12 }}>
                        <Text style={{ color: '#4B3FA6', fontSize: 13, fontStyle: 'italic', lineHeight: 20 }}>"{flockInsight.verse}"</Text>
                        <Text style={{ color: '#6D5BD0', fontSize: 12, marginTop: 4 }}>— {flockInsight.verseRef}</Text>
                      </View>
                    </View>
                  )}
                </View>

              </ScrollView>
            );
          })()

        ) : (
        /* ══ NORMAL COLUMNS ══ */
        <View style={w.columns}>

          {/* ── Main feed ── */}
          <View style={w.feed}>
            {/* Search + new button */}
            <View style={w.feedTopBar}>
              <View style={[w.searchBar, { flex: 1 }]}>
                <Ionicons name="search-outline" size={16} color="#9D98AD" />
                <TextInput
                  style={w.searchInput as any}
                  placeholder="Buscar peticiones..."
                  placeholderTextColor="#9D98AD"
                  value={search}
                  onChangeText={setSearch}
                />
              </View>
              <Pressable
                style={w.newBtn}
                onPress={() => { setShowNewForm(true); setSelected(null); }}
              >
                <Ionicons name="add" size={16} color="#fff" />
                <Text style={w.newBtnTxt}>Nueva Petición</Text>
              </Pressable>
            </View>

            {/* Filter chips */}
            <View style={w.chipsRow}>
              {CHIPS.map(chip => (
                <Pressable
                  key={chip}
                  style={[w.chip, activeChip === chip && w.chipActive]}
                  onPress={() => setActiveChip(prev => prev === chip ? null : chip)}
                >
                  <Text style={[w.chipTxt, activeChip === chip && w.chipTxtActive]}>{chip}</Text>
                </Pressable>
              ))}
            </View>

            {/* Cards */}
            {loading ? (
              <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', gap: 12 }}>
                <ActivityIndicator color="#6D5BD0" size="large" />
                <Text style={{ color: '#9D98AD', fontSize: 13 }}>Cargando peticiones…</Text>
              </View>
            ) : (
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 8 }}>
                {filtered.length === 0 && (
                  activeNav === 'incoming' && requests.length === 0 && !search && !activeChip ? (
                    /* First-run welcome — fresh ministry, no requests yet */
                    <View style={{ paddingTop: 64, alignItems: 'center' }}>
                      <View style={[w.card, { padding: 28, maxWidth: 420, width: '100%' as any, alignItems: 'center' }]}>
                        <Text style={{ fontSize: 32, marginBottom: 10 }}>👋</Text>
                        <Text style={{ color: '#2D2A3E', fontSize: 18, fontWeight: '700', marginBottom: 10, textAlign: 'center' }}>
                          Bienvenido a tu War Room
                        </Text>
                        <Text style={{ color: '#6B6680', fontSize: 13, textAlign: 'center', lineHeight: 20, marginBottom: 20 }}>
                          Tu CRM está listo. Comparte tu código de ministerio (en Ajustes) con tu congregación para empezar a recibir peticiones de oración.
                        </Text>
                        <Pressable
                          style={[w.newBtn, { paddingHorizontal: 20, paddingVertical: 10 }]}
                          onPress={() => { setActiveNav('ajustes'); setSelected(null); }}
                        >
                          <Text style={w.newBtnTxt}>Ir a Ajustes →</Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : (
                    <View style={{ paddingTop: 48, alignItems: 'center', gap: 10 }}>
                      <Ionicons name="checkmark-circle-outline" size={44} color="#1e293b" />
                      <Text style={{ color: '#9D98AD', fontSize: 14 }}>Sin peticiones en esta vista</Text>
                    </View>
                  )
                )}
                {filtered.map(item => {
                  const isHov = hoveredId === item.id;
                  const isSel = selected?.id === item.id;
                  const catColor = CAT_COLORS[item.category ?? ''] ?? '#6D5BD0';
                  const assignName = localAssign[item.id] ?? item.assigned_to ?? null;
                  return (
                    <Pressable
                      key={item.id}
                      style={[w.card, item.urgent && w.cardUrgent, isSel && w.cardSelected, isHov && !isSel && w.cardHover]}
                      onPress={() => selectRequest(item)}
                      onHoverIn={() => setHoveredId(item.id)}
                      onHoverOut={() => setHoveredId(null)}
                    >
                      <View style={w.cardRow}>
                        <Text style={w.cardName}>
                          {item.title ?? 'Anónimo'} {toFlag(item.country_code)}
                        </Text>
                        <Text style={w.cardTime}>{timeAgo(item.created_at)}</Text>
                      </View>
                      <View style={[w.cardRow, { marginBottom: 8 }]}>
                        <View style={[w.badge, { backgroundColor: catColor + '22', borderColor: catColor + '55' }]}>
                          <Text style={[w.badgeTxt, { color: catColor }]}>
                            {item.category ? item.category.charAt(0).toUpperCase() + item.category.slice(1) : 'Otro'}
                          </Text>
                        </View>
                        {item.urgent && (
                          <View style={w.urgentBadge}><Text style={w.urgentTxt}>⚡ URGENTE</Text></View>
                        )}
                      </View>
                      <Text style={w.cardExcerpt}>{item.content}</Text>
                      <View style={[w.cardRow, { marginTop: 10 }]}>
                        {assignName ? (
                          <View style={w.assignedRow}>
                            <View style={w.assignedAvatar}>
                              <Text style={w.assignedAvatarTxt}>{getInitials(assignName)}</Text>
                            </View>
                            <Text style={w.assignedName}>{assignName}</Text>
                          </View>
                        ) : (
                          <Text style={w.unassigned}>Sin asignar</Text>
                        )}
                        {isHov && (
                          <View style={w.hoverActions}>
                            <Pressable style={[w.hoverBtn, { backgroundColor: '#6D5BD0' }]}
                              onPress={() => selectRequest(item)}>
                              <Text style={w.hoverBtnTxt}>Asignar</Text>
                            </Pressable>
                            <Pressable style={[w.hoverBtn, { backgroundColor: '#1e3a5f' }]}
                              onPress={() => updateStatus(item.id, 'in_battle')}>
                              <Text style={w.hoverBtnTxt}>En Batalla</Text>
                            </Pressable>
                            <Pressable style={[w.hoverBtn, { backgroundColor: '#78350f' }]}
                              onPress={() => updateStatus(item.id, 'victory')}>
                              <Text style={w.hoverBtnTxt}>Victoria</Text>
                            </Pressable>
                            <Pressable style={[w.hoverBtn, { backgroundColor: '#14532d' }]}
                              onPress={() => shareWhatsApp(
                                `🙏 Petición de oración${item.urgent ? ' (URGENTE)' : ''} — ${item.category ?? ''}: "${(item.content || '').slice(0, 200)}". Oremos juntos. 🕊️`
                              )}>
                              <Text style={w.hoverBtnTxt}>WhatsApp</Text>
                            </Pressable>
                          </View>
                        )}
                      </View>
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
          </View>

          {/* ── Detail / New Form panel ── */}
          <View style={w.detail}>
            {/* NEW PRAYER FORM */}
            {showNewForm ? (
              <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 40 }}>
                <View style={[w.cardRow, { marginBottom: 20 }]}>
                  <Text style={w.detailName}>Nueva Petición</Text>
                  <Pressable onPress={() => setShowNewForm(false)}>
                    <Ionicons name="close" size={20} color="#9D98AD" />
                  </Pressable>
                </View>

                <Text style={w.sectionLbl}>NOMBRE DEL SOLICITANTE</Text>
                <TextInput
                  style={[w.formInput as any, { marginBottom: 16 }]}
                  placeholder="Ej. María González"
                  placeholderTextColor="#9D98AD"
                  value={newName}
                  onChangeText={setNewName}
                />

                <Text style={w.sectionLbl}>PAÍS</Text>
                <CountrySelect value={newCountry} onChange={setNewCountry} />

                <Text style={w.sectionLbl}>CATEGORÍA</Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
                  {NEW_CATS.map(cat => (
                    <Pressable
                      key={cat}
                      style={[w.catPill, newCat === cat && w.catPillActive]}
                      onPress={() => setNewCat(cat)}
                    >
                      <Text style={[w.catPillTxt, newCat === cat && { color: '#fff' }]}>
                        {cat.charAt(0).toUpperCase() + cat.slice(1)}
                      </Text>
                    </Pressable>
                  ))}
                </View>

                <View style={[w.cardRow, { marginBottom: 16 }]}>
                  <Text style={[w.sectionLbl, { marginBottom: 0 }]}>¿URGENTE?</Text>
                  <Switch
                    value={newUrgent}
                    onValueChange={setNewUrgent}
                    trackColor={{ false: '#1e293b', true: '#6D5BD0' }}
                    thumbColor={newUrgent ? '#4B3FA6' : '#9D98AD'}
                  />
                </View>

                <Text style={w.sectionLbl}>PETICIÓN</Text>
                <TextInput
                  style={[w.noteInput as any, { minHeight: 120, marginBottom: 16 }]}
                  placeholder="Describe la situación…"
                  placeholderTextColor="#9D98AD"
                  value={newContent}
                  onChangeText={setNewContent}
                  multiline
                  textAlignVertical="top"
                />

                <Text style={w.sectionLbl}>VISIBILIDAD</Text>
                {([
                  { key: 'private',      label: '🔒 Privada',      desc: 'Solo pastores/intercesores' },
                  { key: 'circle',       label: '👥 Mi círculo',   desc: 'Visible al equipo asignado' },
                  { key: 'congregation', label: '🌍 Congregación', desc: 'Enviar a la Pared de Oración' },
                ] as const).map(vis => (
                  <Pressable
                    key={vis.key}
                    style={[w.card, { marginBottom: 8, flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12 }, newVisibility === vis.key && { borderColor: '#6D5BD0', borderWidth: 2 }]}
                    onPress={() => setNewVisibility(vis.key)}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: newVisibility === vis.key ? '#2D2A3E' : '#6B6680', fontWeight: '600', fontSize: 13 }}>{vis.label}</Text>
                      <Text style={{ color: '#9D98AD', fontSize: 11 }}>{vis.desc}</Text>
                    </View>
                    {newVisibility === vis.key && <Ionicons name="checkmark-circle" size={18} color="#6D5BD0" />}
                  </Pressable>
                ))}

                {newVisibility === 'congregation' && (
                  <Pressable
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 16 }}
                    onPress={() => setNewAnonymous(v => !v)}
                  >
                    <View style={{ width: 20, height: 20, borderRadius: 4, borderWidth: 1, borderColor: newAnonymous ? '#6D5BD0' : '#9D98AD', backgroundColor: newAnonymous ? '#6D5BD0' : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
                      {newAnonymous && <Ionicons name="checkmark" size={12} color="#fff" />}
                    </View>
                    <Text style={{ color: '#6B6680', fontSize: 13 }}>Publicar como anónimo</Text>
                  </Pressable>
                )}

                {submitErr ? <Text style={{ color: '#f87171', fontSize: 12, marginBottom: 12 }}>{submitErr}</Text> : null}

                <Pressable style={[w.victoriaBtn, { backgroundColor: '#6D5BD0' }]} onPress={handleSubmitNew} disabled={submitting}>
                  {submitting
                    ? <ActivityIndicator color="#fff" />
                    : <Text style={[w.victoriaTxt, { color: '#fff' }]}>Agregar al War Room</Text>}
                </Pressable>
              </ScrollView>

            ) : !selected ? (
              <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                <Ionicons name="hand-left-outline" size={40} color="#9D98AD" />
                <Text style={w.detailEmpty}>Selecciona una petición</Text>
              </View>

            ) : (
              /* DETAIL VIEW */
              <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 40 }}>
                <View style={[w.cardRow, { marginBottom: 4 }]}>
                  <Text style={w.detailName}>{selected.title ?? 'Anónimo'} {toFlag(selected.country_code)}</Text>
                  <Pressable onPress={() => setSelected(null)}>
                    <Ionicons name="close" size={20} color="#9D98AD" />
                  </Pressable>
                </View>

                <View style={[w.cardRow, { marginBottom: 16 }]}>
                  <View style={[w.badge, { backgroundColor: selectedCatColor + '22' }]}>
                    <Text style={[w.badgeTxt, { color: selectedCatColor }]}>
                      {selected.category ? selected.category.charAt(0).toUpperCase() + selected.category.slice(1) : 'Otro'}
                    </Text>
                  </View>
                  {selected.urgent && <View style={w.urgentBadge}><Text style={w.urgentTxt}>⚡ URGENTE</Text></View>}
                </View>

                {requesterProfile && (
                  <View style={[w.card, { marginBottom: 16, padding: 12 }]}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                      <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: '#EEEAFB', alignItems: 'center', justifyContent: 'center' }}>
                        <Text style={{ color: '#4B3FA6', fontWeight: '700', fontSize: 13 }}>{getInitials(requesterProfile.full_name ?? '?')}</Text>
                      </View>
                      <Text style={{ color: '#fff', fontWeight: '700', fontSize: 14 }}>{requesterProfile.full_name ?? 'Miembro'}</Text>
                    </View>
                    {(requesterProfile.city || requesterProfile.country) && (
                      <Text style={{ color: '#6B6680', fontSize: 12, marginBottom: 4 }}>
                        📍 {[requesterProfile.city, requesterProfile.country].filter(Boolean).join(', ')}
                      </Text>
                    )}
                    {requesterProfile.phone && (
                      <Pressable onPress={() => Linking.openURL(`https://wa.me/${requesterProfile.phone.replace(/[^0-9]/g, '')}`)}>
                        <Text style={{ color: '#4ade80', fontSize: 12, marginBottom: 4 }}>📱 {requesterProfile.phone}</Text>
                      </Pressable>
                    )}
                    {requesterProfile.church && (
                      <Text style={{ color: '#6B6680', fontSize: 12 }}>⛪ {requesterProfile.church}</Text>
                    )}
                  </View>
                )}

                <View style={w.prayerBox}>
                  <Text style={w.prayerTxt}>{selected.content}</Text>
                </View>

                <Text style={w.sectionLbl}>ESTADO</Text>
                <View style={w.stepper}>
                  {(['Entrante', 'En Batalla', 'Victoria'] as const).map((step, idx) => (
                    <React.Fragment key={step}>
                      <View style={{ alignItems: 'center', gap: 4 }}>
                        <View style={[w.stepDot, statusStep >= idx && w.stepDotActive]}>
                          {statusStep >= idx && <Ionicons name="checkmark" size={10} color="#fff" />}
                        </View>
                        <Text style={[w.stepLbl, statusStep >= idx && w.stepLblActive]}>{step}</Text>
                      </View>
                      {idx < 2 && <View style={[w.stepLine, statusStep > idx && { backgroundColor: '#6D5BD0' }]} />}
                    </React.Fragment>
                  ))}
                </View>

                <Text style={w.sectionLbl}>INTERCESOR ASIGNADO</Text>
                {(localAssign[selected.id] ?? selected.assigned_to) ? (
                  <View style={w.assignedBig}>
                    <View style={w.assignedAvatarBig}>
                      <Text style={w.assignedAvatarTxt}>
                        {getInitials(localAssign[selected.id] ?? selected.assigned_to ?? '')}
                      </Text>
                    </View>
                    <Text style={{ color: '#2D2A3E', fontSize: 15, flex: 1 }}>
                      {localAssign[selected.id] ?? selected.assigned_to ?? 'Sin asignar'}
                    </Text>
                    <Pressable
                      style={w.contactBtn}
                      onPress={() => openWhatsApp(
                        undefined,
                        `Hola ${(localAssign[selected.id] ?? selected.assigned_to ?? '').split(' ')[0]}, te asigné una nueva petición de oración en el War Room: "${(selected.content || '').slice(0, 120)}". ¡Gracias por interceder! 🙏`
                      )}
                    >
                      <Text style={{ color: '#4B3FA6', fontSize: 13, fontWeight: '600' }}>Avisar por WhatsApp</Text>
                    </Pressable>
                  </View>
                ) : (
                  <TextInput
                    style={w.interInput as any}
                    placeholder="Nombre del intercesor…"
                    placeholderTextColor="#9D98AD"
                    value={interSearch}
                    onChangeText={setInterSearch}
                    onSubmitEditing={() => {
                      if (interSearch.trim()) {
                        setLocalAssign(prev => ({ ...prev, [selected.id]: interSearch.trim() }));
                        setInterSearch('');
                      }
                    }}
                  />
                )}

                <Text style={[w.sectionLbl, { marginTop: 20 }]}>NOTA PASTORAL</Text>
                <TextInput
                  style={w.noteInput as any}
                  placeholder="Añade una nota privada…"
                  placeholderTextColor="#9D98AD"
                  value={note}
                  onChangeText={setNote}
                  multiline
                  textAlignVertical="top"
                />
                <Pressable
                  style={[w.saveNoteBtn, noteSaving && { opacity: 0.6 }]}
                  onPress={handleSaveNote}
                  disabled={noteSaving}
                >
                  <Text style={w.saveNoteTxt}>{noteSaving ? 'Guardando…' : 'Guardar nota'}</Text>
                </Pressable>

                {/* WhatsApp — first action: contact the requester with context */}
                <Pressable
                  style={w.whatsappBtn}
                  onPress={() => openWhatsApp(
                    requesterProfile?.phone,
                    `Hola ${requesterProfile?.full_name?.split(' ')[0] ?? ''}, soy ${currentUserName || 'tu pastor'}. Estamos orando por tu petición: "${(selected.content || '').slice(0, 120)}". Dios te bendiga. 🙏`
                  )}
                >
                  <Text style={w.whatsappTxt}>📲 Contactar por WhatsApp</Text>
                </Pressable>

                {/* Share to the congregation's WhatsApp group/community */}
                <Pressable
                  style={w.shareGroupBtn}
                  onPress={() => shareWhatsApp(
                    selected.status === 'victory'
                      ? `🏆 ¡Testimonio de victoria! Dios respondió la oración por ${selected.category ?? 'esta petición'}${selected.testimony ? `: "${selected.testimony}"` : ''}. ¡Gloria a Dios! 🙌`
                      : `🙏 Petición de oración para la congregación${selected.urgent ? ' (URGENTE)' : ''} — ${selected.category ?? ''}: "${(selected.content || '').slice(0, 200)}". Oremos juntos. 🕊️`
                  )}
                >
                  <Text style={w.shareGroupTxt}>👥 Compartir al grupo</Text>
                </Pressable>

                {/* ✨ AI Suggestion button */}
                <Pressable
                  style={{ backgroundColor: 'rgba(124,58,237,0.08)', borderWidth: 1, borderColor: 'rgba(124,58,237,0.2)', borderRadius: 12, height: 40, alignItems: 'center', justifyContent: 'center', marginBottom: 12, flexDirection: 'row', gap: 6 }}
                  onPress={async () => {
                    setAiLoading(true);
                    setAiSuggestion(null);
                    const result = await getAISuggestion(selected.content, selected.category ?? 'otro', 'pastor');
                    setAiSuggestion(result);
                    setAiLoading(false);
                  }}
                  disabled={aiLoading}
                >
                  {aiLoading && <ActivityIndicator color="#4B3FA6" size="small" />}
                  <Text style={{ color: '#4B3FA6', fontSize: 13, fontWeight: '500' }}>
                    {aiLoading ? 'Consultando IA…' : '✨ Sugerencia IA'}
                  </Text>
                </Pressable>

                {/* AI result card */}
                {aiSuggestion && (
                  <View style={[w.aiCard, { marginBottom: 12 }]}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 12 }}>
                      <Text style={{ fontSize: 14 }}>✨</Text>
                      <Text style={{ color: '#4B3FA6', fontSize: 14, fontWeight: '600' }}>Sugerencia pastoral</Text>
                    </View>
                    <View style={{ backgroundColor: 'rgba(124,58,237,0.08)', borderRadius: 12, padding: 14, marginBottom: 10 }}>
                      <Text style={{ color: '#c4b5fd', fontSize: 14, fontStyle: 'italic', lineHeight: 22 }}>
                        {aiSuggestion.verse}
                      </Text>
                      <Text style={{ color: '#6D5BD0', fontSize: 12, textAlign: 'right', marginTop: 6 }}>
                        {aiSuggestion.verseRef}
                      </Text>
                    </View>
                    <Text style={[w.sectionLbl, { marginBottom: 4 }]}>ORACIÓN SUGERIDA</Text>
                    <Text style={{ color: '#6B6680', fontSize: 13, lineHeight: 20, marginBottom: 12 }}>
                      {aiSuggestion.prayer}
                    </Text>
                    <Pressable
                      style={{ backgroundColor: '#EEEAFB', borderRadius: 8, height: 36, alignItems: 'center', justifyContent: 'center' }}
                      onPress={() => setNote(prev =>
                        prev
                          ? `${prev}\n\n${aiSuggestion.verseRef}: ${aiSuggestion.verse}\n\n${aiSuggestion.prayer}`
                          : `${aiSuggestion.verseRef}: ${aiSuggestion.verse}\n\n${aiSuggestion.prayer}`
                      )}
                    >
                      <Text style={{ color: '#4B3FA6', fontSize: 13, fontWeight: '600' }}>Copiar como nota pastoral</Text>
                    </Pressable>
                  </View>
                )}

                {/* Marcar Victoria */}
                <Pressable
                  style={[w.victoriaBtn, selected.status === 'victory' && { backgroundColor: '#9D98AD' }]}
                  onPress={() => updateStatus(selected.id, selected.status === 'victory' ? 'incoming' : 'victory')}
                >
                  <Text style={w.victoriaTxt}>
                    {selected.status === 'victory' ? 'Regresar a Bandeja' : 'Marcar Victoria 🏆'}
                  </Text>
                </Pressable>
              </ScrollView>
            )}
          </View>

        </View>
        )}
      </View>
    </View>
  );
}

// ─────────────────────────────────────────────────────────────
//  MOBILE TYPES + CONSTANTS  (unchanged)
// ─────────────────────────────────────────────────────────────
type ViewMode    = 'personal' | 'family' | 'dashboard';
type CrisisFilter = 'all' | 'Salud' | 'Finanzas' | 'urgent';

const CRISIS_FILTERS: { id: CrisisFilter; label: string; icon: string; color: string }[] = [
  { id: 'all',      label: 'Todos',    icon: 'view-grid',      color: '#9D98AD' },
  { id: 'Salud',    label: 'Salud',    icon: 'heart-pulse',    color: '#DC2626' },
  { id: 'Finanzas', label: 'Finanzas', icon: 'briefcase',      color: '#2563EB' },
  { id: 'urgent',   label: 'Crisis',   icon: 'alarm-light',    color: '#EF4444' },
];

// ─────────────────────────────────────────────────────────────
//  HOME SCREEN  (mobile layout — unchanged)
// ─────────────────────────────────────────────────────────────
export default function HomeScreen() {
  // Web branch — renders full CRM, skips all mobile code
  if (Platform.OS === 'web') return <WebCRM />;

  const [user, setUser] = useState<User | null>(null);
  const [prayers, setPrayers] = useState<Prayer[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [activeTab, setActiveTab] = useState<'active' | 'answered'>('active');
  const [viewMode, setViewMode] = useState<ViewMode>('personal');
  const [selectedPrayer, setSelectedPrayer] = useState<Prayer | null>(null);
  const [isFormVisible, setFormVisible] = useState(false);
  const [appLang, setAppLang] = useState<'es' | 'en'>('es');
  const [isSpeaking, setIsSpeaking] = useState(false);

  // Dashboard pastoral
  const [crisisFilter, setCrisisFilter] = useState<CrisisFilter>('all');
  const [trendInsight, setTrendInsight] = useState<TrendInsight | null>(null);
  const [trendLoading, setTrendLoading] = useState(false);
  const [isTrendModalVisible, setTrendModalVisible] = useState(false);

  const t = TEXTS[appLang];
  const authorName = user?.email?.split('@')[0] ?? 'Pastor';
  const familyId = (user?.user_metadata?.family_id as string) ?? 'familia_martinez';
  const isPastor = viewMode === 'dashboard';

  useEffect(() => {
    supabase.auth.getUser().then(({ data: { user } }) => setUser(user));
  }, []);

  const loadPrayers = async () => {
    setLoading(true);
    try {
      const data = viewMode === 'dashboard'
        ? await fetchAllPrayersForPastor()
        : await fetchPrayers(viewMode, familyId);
      setPrayers(data);
    } catch (error) {
      console.error('Error cargando peticiones:', error);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (user) loadPrayers();
  }, [viewMode, user]);

  const applycrisisFilter = (p: Prayer): boolean => {
    if (crisisFilter === 'all') return true;
    if (crisisFilter === 'Salud') return p.category === 'Salud';
    if (crisisFilter === 'Finanzas') return p.category === 'Negocios';
    if (crisisFilter === 'urgent') return p.special_mode === 'urgent';
    return true;
  };

  const stats = {
    total: prayers.length,
    crisis: prayers.filter(p => p.special_mode === 'urgent' || p.category === 'Salud').length,
    newThisWeek: prayers.filter(p => {
      const days = (Date.now() - new Date(p.created_at).getTime()) / 86400000;
      return days <= 7;
    }).length,
    byCategory: Object.keys(CATEGORIES).map(cat => ({
      cat,
      count: prayers.filter(p => p.category === cat).length,
    })).sort((a, b) => b.count - a.count),
  };

  const handleAnalyzeTrends = async () => {
    if (prayers.length === 0) {
      Alert.alert('Sin datos', 'No hay peticiones activas para analizar.');
      return;
    }
    setTrendLoading(true);
    setTrendModalVisible(true);
    try {
      const insight = await analyzeTrends(prayers, appLang);
      setTrendInsight(insight);
    } catch (error) {
      console.error('[Victoria Pastoral]', error);
      Alert.alert('Error', 'Victoria no pudo generar el análisis. Verifica la conexión.');
      setTrendModalVisible(false);
    } finally {
      setTrendLoading(false);
    }
  };

  const handleToggleStatus = async (id: number) => {
    const prayer = prayers.find(p => p.id === id);
    if (!prayer) return;
    const newStatus = prayer.status === 'active' ? 'answered' : 'active';
    setPrayers(current => current.map(p => p.id === id ? { ...p, status: newStatus } : p));
    if (newStatus === 'answered' && selectedPrayer?.id === id) setSelectedPrayer(null);
    try {
      await updatePrayerStatus(id, newStatus);
    } catch {
      loadPrayers();
    }
  };

  const handleDeletePrayer = (id: number) => {
    Alert.alert(
      'Eliminar Petición',
      '¿Estás seguro? Esta acción no se puede deshacer.',
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Eliminar',
          style: 'destructive',
          onPress: async () => {
            setPrayers(current => current.filter(p => p.id !== id));
            setSelectedPrayer(null);
            try {
              await deletePrayer(id);
            } catch {
              Alert.alert('Error', 'No se pudo eliminar la petición.');
              loadPrayers();
            }
          },
        },
      ]
    );
  };

  const speakPrayer = (prayer: Prayer) => {
    if (isSpeaking) { Speech.stop(); setIsSpeaking(false); return; }
    if (!prayer.long_prayer && !prayer.verse_text) {
      Alert.alert('Error de Audio', 'No hay texto para leer.');
      return;
    }
    setIsSpeaking(true);
    Speech.speak(`Situación: ${prayer.title}. La palabra dice: ${prayer.verse_text}. Oración: ${prayer.long_prayer}`, {
      language: prayer.lang === 'en' ? 'en-US' : 'es-ES',
      rate: 0.9,
      onDone: () => setIsSpeaking(false),
      onStopped: () => setIsSpeaking(false),
      onError: () => setIsSpeaking(false),
    });
  };

  useEffect(() => {
    if (!selectedPrayer) { Speech.stop(); setIsSpeaking(false); }
  }, [selectedPrayer]);

  const PrayerCard = ({ item }: { item: Prayer }) => {
    const theme = CATEGORIES[item.category] || CATEGORIES['Negocios'];
    const mode = SPECIAL_MODES.find(m => m.id === item.special_mode) || SPECIAL_MODES[0];
    const itemLang = TEXTS[item.lang || 'es'];
    return (
      <TouchableOpacity style={styles.card} activeOpacity={0.9} onPress={() => setSelectedPrayer(item)}>
        <View style={styles.cardHeader}>
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <View style={[styles.categoryBadge, { backgroundColor: theme.bg }]}>
              <MaterialCommunityIcons name={theme.icon as any} size={14} color={theme.color} />
              <Text style={[styles.categoryText, { color: theme.color }]}>{itemLang.cats[item.category]}</Text>
            </View>
            {item.author_name && (
              <View style={styles.sharedBadge}>
                <Ionicons name="person" size={12} color="#64748B" />
                <Text style={styles.sharedText}>{item.author_name}</Text>
              </View>
            )}
          </View>
          {mode.id !== 'none' && (
            <View style={[styles.modeBadge, { backgroundColor: mode.color + '20' }]}>
              <MaterialCommunityIcons name={mode.icon as any} size={16} color={mode.color} />
            </View>
          )}
        </View>
        <Text style={styles.cardTitle} numberOfLines={1}>{item.title}</Text>
        <Text style={styles.versePreview} numberOfLines={1}>
          <Text style={{ fontWeight: '700' }}>{item.verse}</Text>
          <Text style={{ fontSize: 10, color: '#94A3B8' }}> ({item.bible_version})</Text>
        </Text>
        {item.status === 'active' && !isPastor && (
          <TouchableOpacity style={styles.quickWinBtn} onPress={() => handleToggleStatus(item.id)}>
            <MaterialCommunityIcons name="checkbox-blank-circle-outline" size={20} color="#CBD5E1" />
            <Text style={styles.quickWinText}>{itemLang.detail.btnVictory}</Text>
          </TouchableOpacity>
        )}
      </TouchableOpacity>
    );
  };

  const currentTheme = selectedPrayer ? CATEGORIES[selectedPrayer.category] : CATEGORIES['Negocios'];
  const filteredPrayers = isPastor
    ? prayers.filter(applycrisisFilter)
    : prayers.filter(p => p.status === activeTab);

  const DashboardHeader = () => (
    <View style={styles.dashboardContainer}>
      <View style={styles.statsRow}>
        <View style={[styles.statCard, { borderLeftColor: '#2563EB' }]}>
          <Text style={styles.statNumber}>{stats.total}</Text>
          <Text style={styles.statLabel}>Activas</Text>
        </View>
        <View style={[styles.statCard, { borderLeftColor: '#EF4444' }]}>
          <Text style={[styles.statNumber, { color: '#EF4444' }]}>{stats.crisis}</Text>
          <Text style={styles.statLabel}>Crisis</Text>
        </View>
        <View style={[styles.statCard, { borderLeftColor: '#10B981' }]}>
          <Text style={[styles.statNumber, { color: '#10B981' }]}>{stats.newThisWeek}</Text>
          <Text style={styles.statLabel}>Esta semana</Text>
        </View>
      </View>

      <View style={styles.categoryBar}>
        {stats.byCategory.filter(c => c.count > 0).map(({ cat, count }) => {
          const theme = CATEGORIES[cat];
          const pct = stats.total > 0 ? (count / stats.total) * 100 : 0;
          return (
            <View key={cat} style={[styles.categoryBarSegment, { flex: count, backgroundColor: theme.color }]}>
              {pct >= 15 && <Text style={styles.categoryBarLabel}>{count}</Text>}
            </View>
          );
        })}
      </View>
      <View style={styles.categoryLegend}>
        {stats.byCategory.filter(c => c.count > 0).map(({ cat }) => (
          <View key={cat} style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: CATEGORIES[cat].color }]} />
            <Text style={styles.legendText}>{cat}</Text>
          </View>
        ))}
      </View>

      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.crisisFilters}>
        {CRISIS_FILTERS.map(f => (
          <TouchableOpacity
            key={f.id}
            style={[styles.crisisChip, crisisFilter === f.id && { backgroundColor: f.color, borderColor: f.color }]}
            onPress={() => setCrisisFilter(f.id)}
          >
            <MaterialCommunityIcons name={f.icon as any} size={14} color={crisisFilter === f.id ? '#fff' : f.color} />
            <Text style={[styles.crisisChipText, crisisFilter === f.id && { color: '#fff' }]}>{f.label}</Text>
            {f.id !== 'all' && (
              <Text style={[styles.crisisChipCount, crisisFilter === f.id && { color: '#fff' }]}>
                {f.id === 'Salud' ? prayers.filter(p => p.category === 'Salud').length
                  : f.id === 'Finanzas' ? prayers.filter(p => p.category === 'Negocios').length
                  : prayers.filter(p => p.special_mode === 'urgent').length}
              </Text>
            )}
          </TouchableOpacity>
        ))}
      </ScrollView>

      <TouchableOpacity style={styles.victoriaButton} onPress={handleAnalyzeTrends} disabled={trendLoading}>
        <MaterialCommunityIcons name="chart-timeline-variant" size={20} color="#fff" />
        <Text style={styles.victoriaButtonText}>Victoria: Analizar Tendencias</Text>
      </TouchableOpacity>
    </View>
  );

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="dark-content" />

      <View style={styles.header}>
        <View style={{ flex: 1 }}>
          <Text style={styles.headerTitle}>
            {isPastor ? 'Pastor Edition' : 'My War Room'}
          </Text>
          <Text style={styles.headerUser}>{user?.email ?? ''}</Text>
          <View style={styles.spaceSelector}>
            <TouchableOpacity
              onPress={() => setViewMode('personal')}
              style={[styles.spaceBtn, viewMode === 'personal' && styles.spaceBtnActive]}
            >
              <Text style={[styles.spaceText, viewMode === 'personal' && { color: '#fff' }]}>🔒 Personal</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => setViewMode('family')}
              style={[styles.spaceBtn, viewMode === 'family' && styles.spaceBtnActive]}
            >
              <Text style={[styles.spaceText, viewMode === 'family' && { color: '#fff' }]}>👨‍👩‍👧‍👦 Familia</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => setViewMode('dashboard')}
              style={[styles.spaceBtn, styles.spaceBtnPastor, viewMode === 'dashboard' && styles.spaceBtnPastorActive]}
            >
              <Text style={[styles.spaceText, viewMode === 'dashboard' && { color: '#fff' }]}>⛪ Pastor</Text>
            </TouchableOpacity>
          </View>
        </View>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          {!isPastor && (
            <TouchableOpacity style={styles.addButton} onPress={() => setFormVisible(true)}>
              <Ionicons name="add" size={28} color="#fff" />
            </TouchableOpacity>
          )}
          <TouchableOpacity style={styles.logoutButton} onPress={() => supabase.auth.signOut()}>
            <Ionicons name="log-out-outline" size={22} color="#64748B" />
          </TouchableOpacity>
        </View>
      </View>

      {!isPastor && (
        <View style={styles.tabsContainer}>
          <TouchableOpacity style={[styles.tab, activeTab === 'active' && styles.activeTab]} onPress={() => setActiveTab('active')}>
            <Text style={[styles.tabText, activeTab === 'active' && styles.activeTabText]}>
              {t.tabs.battle} ({prayers.filter(p => p.status === 'active').length})
            </Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.tab, activeTab === 'answered' && styles.activeTab]} onPress={() => setActiveTab('answered')}>
            <Text style={[styles.tabText, activeTab === 'answered' && styles.activeTabText]}>
              {t.tabs.victory} ({prayers.filter(p => p.status === 'answered').length})
            </Text>
          </TouchableOpacity>
        </View>
      )}

      {loading
        ? <ActivityIndicator style={{ marginTop: 50 }} size="large" color="#2563EB" />
        : (
          <FlatList
            data={filteredPrayers}
            keyExtractor={item => item.id.toString()}
            renderItem={({ item }) => <PrayerCard item={item} />}
            contentContainerStyle={styles.listContent}
            ListHeaderComponent={isPastor ? <DashboardHeader /> : null}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); loadPrayers(); }} />}
            ListEmptyComponent={
              <Text style={styles.emptyText}>
                {isPastor ? 'No hay peticiones activas en la congregación.' : 'No hay peticiones en este espacio.'}
              </Text>
            }
          />
        )
      }

      {!isPastor && (
        <PrayerForm
          visible={isFormVisible}
          onClose={() => setFormVisible(false)}
          onSaved={() => { setFormVisible(false); loadPrayers(); }}
          familyId={familyId}
          authorName={authorName}
          appLang={appLang}
        />
      )}

      <Modal visible={isTrendModalVisible} animationType="slide" presentationStyle="pageSheet">
        <SafeAreaView style={styles.trendModal}>
          <View style={styles.trendModalHeader}>
            <View>
              <Text style={styles.trendModalTitle}>Informe Pastoral</Text>
              <Text style={styles.trendModalSubtitle}>Análisis de Victoria</Text>
            </View>
            <TouchableOpacity onPress={() => { setTrendModalVisible(false); setTrendInsight(null); }}>
              <Ionicons name="close" size={28} color="#1E293B" />
            </TouchableOpacity>
          </View>

          {trendLoading && (
            <View style={styles.trendLoadingBox}>
              <ActivityIndicator size="large" color="#7C3AED" />
              <Text style={styles.trendLoadingText}>Victoria está analizando la congregación...</Text>
            </View>
          )}

          {trendInsight && !trendLoading && (
            <ScrollView contentContainerStyle={styles.trendContent}>
              <View style={styles.trendStatsRow}>
                <View style={[styles.trendStat, { borderColor: '#2563EB' }]}>
                  <Text style={[styles.trendStatNum, { color: '#2563EB' }]}>{trendInsight.topAreaCount}</Text>
                  <Text style={styles.trendStatLabel}>{trendInsight.topArea}</Text>
                </View>
                <View style={[styles.trendStat, { borderColor: '#EF4444' }]}>
                  <Text style={[styles.trendStatNum, { color: '#EF4444' }]}>{trendInsight.crisisCount}</Text>
                  <Text style={styles.trendStatLabel}>En crisis</Text>
                </View>
                <View style={[styles.trendStat, { borderColor: '#10B981' }]}>
                  <Text style={[styles.trendStatNum, { color: '#10B981' }]}>{trendInsight.newThisWeek}</Text>
                  <Text style={styles.trendStatLabel}>Esta semana</Text>
                </View>
              </View>
              <View style={styles.trendSection}>
                <Text style={styles.trendSectionTitle}>TENDENCIA SEMANAL</Text>
                <Text style={styles.trendBody}>{trendInsight.weeklyTrend}</Text>
              </View>
              <View style={styles.trendSection}>
                <Text style={styles.trendSectionTitle}>RECOMENDACIONES PASTORALES</Text>
                {trendInsight.recommendations.map((rec, i) => (
                  <View key={i} style={styles.recommendationRow}>
                    <View style={styles.recommendationBullet}>
                      <Text style={styles.recommendationBulletText}>{i + 1}</Text>
                    </View>
                    <Text style={styles.recommendationText}>{rec}</Text>
                  </View>
                ))}
              </View>
              <View style={styles.pastoralVerse}>
                <MaterialCommunityIcons name="star-four-points" size={16} color="#7C3AED" />
                <Text style={styles.pastoralVerseRef}> {trendInsight.pastoralVerse}</Text>
                <Text style={styles.pastoralVerseText}>"{trendInsight.pastoralVerseText}"</Text>
              </View>
            </ScrollView>
          )}
        </SafeAreaView>
      </Modal>

      <Modal visible={selectedPrayer !== null} animationType="slide" onRequestClose={() => setSelectedPrayer(null)}>
        {selectedPrayer && (
          <View style={styles.modalContainer}>
            <View style={styles.modalHeader}>
              <TouchableOpacity onPress={() => setSelectedPrayer(null)}>
                <Ionicons name="close" size={28} color="#333" />
              </TouchableOpacity>
              <View style={{ flexDirection: 'row', gap: 12 }}>
                <TouchableOpacity onPress={() => speakPrayer(selectedPrayer)} style={styles.iconBtn}>
                  <Ionicons name={isSpeaking ? 'stop-circle' : 'volume-high'} size={26} color="#2563EB" />
                </TouchableOpacity>
                <TouchableOpacity onPress={() => Share.share({ message: `🔥 ${selectedPrayer.title}\n📖 ${selectedPrayer.verse_text}\n🙏 ${selectedPrayer.long_prayer}` })} style={styles.iconBtn}>
                  <Ionicons name="share-outline" size={26} color="#2563EB" />
                </TouchableOpacity>
                {!isPastor && (
                  <TouchableOpacity onPress={() => handleDeletePrayer(selectedPrayer.id)} style={styles.iconBtn}>
                    <Ionicons name="trash-outline" size={26} color="#EF4444" />
                  </TouchableOpacity>
                )}
              </View>
            </View>
            <ScrollView contentContainerStyle={styles.modalScroll}>
              <Text style={styles.modalTitle}>{selectedPrayer.title}</Text>
              <View style={[styles.scriptureBox, { borderLeftColor: currentTheme.color }]}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 10 }}>
                  <Text style={[styles.scriptureRef, { color: currentTheme.color }]}>{selectedPrayer.verse}</Text>
                  <Text style={{ fontSize: 12, color: '#94A3B8', fontWeight: '600' }}>{selectedPrayer.bible_version}</Text>
                </View>
                <Text style={styles.scriptureText}>"{selectedPrayer.verse_text}"</Text>
              </View>
              <Text style={styles.meditationLabel}>{TEXTS[selectedPrayer.lang || 'es'].detail.meditationLabel}</Text>
              <Text style={styles.meditationText}>{selectedPrayer.long_prayer}</Text>
            </ScrollView>
            {!isPastor && (
              <View style={styles.modalFooter}>
                <TouchableOpacity
                  style={[styles.bigSuccessButton, selectedPrayer.status === 'answered' && { backgroundColor: '#64748B' }]}
                  onPress={() => handleToggleStatus(selectedPrayer.id)}
                >
                  <Text style={styles.bigButtonText}>
                    {selectedPrayer.status === 'active'
                      ? TEXTS[selectedPrayer.lang || 'es'].detail.btnVictory
                      : TEXTS[selectedPrayer.lang || 'es'].detail.btnReturn}
                  </Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        )}
      </Modal>
    </SafeAreaView>
  );
}

// ─────────────────────────────────────────────────────────────
//  WEB STYLES
// ─────────────────────────────────────────────────────────────
// Responsive: phones/narrow browsers stack the layout vertically instead of
// forcing the fixed-width 3-column desktop CRM (which overflowed horizontally).
const IS_NARROW = Platform.OS === 'web' && Dimensions.get('window').width < 820;

// ─────────────────────────────────────────────────────────────
//  DESIGN TOKENS — "Sanctuary at dawn"
//  Warm, luminous, Apple-style glass. Devotional indigo + coral + gold.
// ─────────────────────────────────────────────────────────────
const C = {
  canvas:    '#FBF7F0',   // warm linen background
  canvasAlt: '#F3ECFE',   // faint lavender wash for depth
  glass:     'rgba(255,255,255,0.72)',
  glassSoft: 'rgba(255,255,255,0.55)',
  glassLine: 'rgba(255,255,255,0.9)',
  hairline:  'rgba(45,42,62,0.08)',
  indigo:    '#6D5BD0',   // primary — devotion
  indigoSoft:'#EEEAFB',
  indigoInk: '#4B3FA6',
  coral:     '#E8846B',   // action warmth
  gold:      '#C99A3E',   // victories / testimony
  sage:      '#4A8C7B',   // in battle / peace
  ink:       '#2D2A3E',   // primary text (aubergine, not black)
  ink2:      '#6B6680',   // secondary text
  ink3:      '#9D98AD',   // muted text
};
const GLASS_SHADOW = { shadowColor: '#2D2A3E', shadowOpacity: 0.08, shadowRadius: 24, shadowOffset: { width: 0, height: 8 }, elevation: 4 };
const BLUR = Platform.OS === 'web' ? ({ backdropFilter: 'blur(20px)', WebkitBackdropFilter: 'blur(20px)' } as any) : {};
// Soft dawn gradient wash behind everything (web only) — luminous, not flat.
const CANVAS_BG = Platform.OS === 'web'
  ? ({ backgroundImage: 'radial-gradient(1100px 620px at 12% -8%, rgba(109,91,208,0.12), transparent 58%), radial-gradient(900px 520px at 102% 2%, rgba(232,132,107,0.10), transparent 55%), radial-gradient(700px 700px at 85% 110%, rgba(201,154,62,0.08), transparent 60%), linear-gradient(180deg, #FBF7F0 0%, #F6F1FB 100%)' } as any)
  : { backgroundColor: '#FBF7F0' };

const w = StyleSheet.create({
  root:    IS_NARROW
    ? { flexDirection: 'column', ...CANVAS_BG, height: '100vh' as any, overflowY: 'auto' as any, overflowX: 'hidden' as any, display: 'flex' as any }
    : { flex: 1, flexDirection: 'row', ...CANVAS_BG, height: '100vh' as any },

  // Sidebar — glass rail
  sidebar:         IS_NARROW
    ? { width: '100%' as any, backgroundColor: C.glass, ...BLUR, borderBottomWidth: 1, borderBottomColor: C.hairline, padding: 16, paddingTop: 20 }
    : { width: 248, backgroundColor: C.glass, ...BLUR, borderRightWidth: 1, borderRightColor: C.hairline, padding: 20, paddingTop: 26 },
  sidebarBrand:    { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 26 },
  sidebarBrandTxt: { fontSize: 20, fontFamily: 'Georgia, serif', fontWeight: '700', color: C.ink, letterSpacing: 0.2 },
  pastorRow:       { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 20 },
  pastorAvatar:    { width: 40, height: 40, borderRadius: 20, backgroundColor: C.indigo, alignItems: 'center', justifyContent: 'center', ...GLASS_SHADOW },
  pastorAvatarTxt: { color: '#fff', fontSize: 14, fontWeight: '700' },
  pastorName:      { color: C.ink, fontSize: 14, fontWeight: '700' },
  pastorSub:       { color: C.ink3, fontSize: 11, marginTop: 2 },
  sidebarDivider:  { height: 1, backgroundColor: C.hairline, marginBottom: 8 },

  navItem:       { flexDirection: 'row', alignItems: 'center', gap: 11, paddingHorizontal: 12, paddingVertical: 11, borderRadius: 14, marginBottom: 3 },
  navItemActive: { backgroundColor: C.indigoSoft },
  navLabel:      { flex: 1, fontSize: 14, color: C.ink2, fontWeight: '500' },
  navLabelActive:{ color: C.indigoInk, fontWeight: '700' },
  navBadge:      { backgroundColor: C.indigo, borderRadius: 10, paddingHorizontal: 7, paddingVertical: 2, minWidth: 20, alignItems: 'center' },
  navBadgeTxt:   { color: '#fff', fontSize: 11, fontWeight: '700' },

  modoHoyRow:    { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 12 },
  modoHoyTxt:    { flex: 1, fontSize: 13, color: C.ink2 },
  toggle:        { width: 38, height: 22, borderRadius: 11, backgroundColor: 'rgba(45,42,62,0.15)', justifyContent: 'center', paddingHorizontal: 3 },
  toggleOn:      { backgroundColor: C.indigo },
  toggleThumb:   { width: 16, height: 16, borderRadius: 8, backgroundColor: '#fff', ...GLASS_SHADOW },
  toggleThumbOn: { backgroundColor: '#fff', alignSelf: 'flex-end' },
  signOutBtn:    { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10 },
  signOutTxt:    { fontSize: 13, color: C.ink2 },

  // Editorial hero — verse of the day
  hero:      { paddingHorizontal: 20, paddingTop: 20, paddingBottom: 6 },
  heroVerse: { fontFamily: 'Georgia, serif', fontSize: IS_NARROW ? 19 : 23, fontStyle: 'italic', color: C.ink, lineHeight: IS_NARROW ? 27 : 32, letterSpacing: -0.2, maxWidth: 680 },
  heroRef:   { fontSize: 13, color: C.coral, fontWeight: '700', marginTop: 8, letterSpacing: 0.3 },

  // Vivid stat blocks
  statsBar:  { flexDirection: 'row', flexWrap: 'wrap' as any, gap: 10, padding: 18, paddingTop: 12 },
  statCard:  IS_NARROW
    ? { flexGrow: 1, flexBasis: '45%' as any, minWidth: 140, minHeight: 92, borderRadius: 18, padding: 16, justifyContent: 'space-between', ...GLASS_SHADOW }
    : { flex: 1, minHeight: 100, borderRadius: 20, padding: 18, justifyContent: 'space-between', ...GLASS_SHADOW },
  statNum:   { fontSize: 34, fontWeight: '800', letterSpacing: -1, color: '#fff', marginTop: 8 },
  statLbl:   { fontSize: 12, color: 'rgba(255,255,255,0.92)', marginTop: 2, fontWeight: '600' },

  // Columns — stack vertically on narrow screens
  columns:   IS_NARROW ? { flexDirection: 'column' } : { flex: 1, flexDirection: 'row' },
  contentRow:IS_NARROW ? { flexDirection: 'column' } : { flex: 1, flexDirection: 'row' },

  feed:      IS_NARROW
    ? { width: '100%' as any, height: '72vh' as any, borderBottomWidth: 1, borderBottomColor: C.hairline }
    : { flex: 1, borderRightWidth: 1, borderRightColor: C.hairline },
  feedTopBar:{ flexDirection: 'row', alignItems: 'center', gap: 10, margin: 18, flexWrap: 'wrap' as any },
  newBtn:    { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: C.indigo, paddingHorizontal: 16, paddingVertical: 10, borderRadius: 14, ...GLASS_SHADOW },
  newBtnTxt: { color: '#fff', fontSize: 13, fontWeight: '700' },
  searchBar: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: C.glassSoft, ...BLUR, borderWidth: 1, borderColor: C.glassLine, borderRadius: 14, paddingHorizontal: 14, height: 44 },
  searchInput:{ flex: 1, color: C.ink, fontSize: 14, outlineStyle: 'none' as any },
  chipsRow:  { flexDirection: 'row', flexWrap: 'wrap' as any, gap: 8, paddingHorizontal: 18, marginBottom: 6 },
  chip:      { alignSelf: 'flex-start' as any, paddingHorizontal: 14, paddingVertical: 7, borderRadius: 99, borderWidth: 1, borderColor: C.hairline, backgroundColor: C.glassSoft },
  chipActive:{ backgroundColor: C.indigo, borderColor: C.indigo },
  chipTxt:   { fontSize: 12, color: C.ink2, fontWeight: '500' },
  chipTxtActive: { color: '#fff', fontWeight: '600' },

  // Cards — glass
  card:        { backgroundColor: C.glass, ...BLUR, borderRadius: 20, padding: 18, borderWidth: 1, borderColor: C.glassLine, ...GLASS_SHADOW },
  cardUrgent:  { borderColor: 'rgba(232,132,107,0.45)', borderLeftWidth: 3, borderLeftColor: C.coral },
  cardHover:   { borderColor: C.indigo, transform: [{ translateY: -2 }] as any },
  cardSelected:{ borderColor: C.indigo, borderWidth: 2 },
  cardRow:     { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 7 },
  cardName:    { color: C.ink, fontSize: 15, fontWeight: '700' },
  cardTime:    { color: C.ink3, fontSize: 12 },
  badge:       { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 8, borderWidth: 1 },
  badgeTxt:    { fontSize: 11, fontWeight: '700' },
  urgentBadge: { backgroundColor: 'rgba(232,132,107,0.16)', paddingHorizontal: 9, paddingVertical: 3, borderRadius: 8 },
  urgentTxt:   { color: '#C65A3D', fontSize: 11, fontWeight: '700' },
  cardExcerpt: { color: C.ink2, fontSize: 13, lineHeight: 20 },
  assignedRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  assignedAvatar:    { width: 24, height: 24, borderRadius: 12, backgroundColor: C.indigoSoft, alignItems: 'center', justifyContent: 'center' },
  assignedAvatarTxt: { color: C.indigoInk, fontSize: 9, fontWeight: '700' },
  assignedName:      { color: C.ink2, fontSize: 12, fontWeight: '500' },
  unassigned:        { color: C.ink3, fontSize: 12 },
  hoverActions:  { flexDirection: 'row', gap: 6, marginLeft: 'auto' as any, flexWrap: 'wrap' as any },
  hoverBtn:      { paddingHorizontal: 13, paddingVertical: 7, borderRadius: 10 },
  hoverBtnTxt:   { color: '#fff', fontSize: 12, fontWeight: '600' },

  // Detail panel — glass
  detail:      IS_NARROW
    ? { width: '100%' as any, minHeight: 620, backgroundColor: C.glass, ...BLUR, borderTopWidth: 1, borderTopColor: C.hairline }
    : { width: 340, backgroundColor: C.glass, ...BLUR, borderLeftWidth: 1, borderLeftColor: C.hairline },
  detailEmpty: { color: C.ink3, fontSize: 15, marginTop: 12 },
  detailName:  { color: C.ink, fontSize: 19, fontWeight: '700', flex: 1 },
  prayerBox:   { backgroundColor: C.indigoSoft, borderRadius: 16, padding: 18, marginBottom: 20 },
  prayerTxt:   { color: C.ink, fontSize: 14, lineHeight: 23 },
  sectionLbl:  { fontSize: 10, fontWeight: '700', color: C.ink3, letterSpacing: 1.2, marginBottom: 10 },

  stepper:     { flexDirection: 'row', alignItems: 'center', marginBottom: 24 },
  stepDot:     { width: 26, height: 26, borderRadius: 13, backgroundColor: C.indigoSoft, alignItems: 'center', justifyContent: 'center' },
  stepDotActive: { backgroundColor: C.indigo },
  stepLbl:     { fontSize: 10, color: C.ink3, textAlign: 'center', marginTop: 4, maxWidth: 56 },
  stepLblActive: { color: C.indigoInk, fontWeight: '600' },
  stepLine:    { flex: 1, height: 2, backgroundColor: C.indigoSoft, marginBottom: 14 },

  assignedBig:    { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: C.canvasAlt, borderRadius: 14, padding: 12, marginBottom: 16 },
  assignedAvatarBig: { width: 34, height: 34, borderRadius: 17, backgroundColor: C.indigo, alignItems: 'center', justifyContent: 'center' },
  contactBtn:     { paddingHorizontal: 13, paddingVertical: 7, borderRadius: 10, borderWidth: 1, borderColor: C.indigo, backgroundColor: C.indigoSoft },
  formInput:      { backgroundColor: C.glassSoft, borderWidth: 1, borderColor: C.hairline, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: C.ink, fontSize: 14, outlineStyle: 'none' as any },
  interInput:     { backgroundColor: C.glassSoft, borderWidth: 1, borderColor: C.hairline, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10, color: C.ink, fontSize: 14, marginBottom: 16, outlineStyle: 'none' as any },
  noteInput:      { backgroundColor: C.glassSoft, borderWidth: 1, borderColor: C.hairline, borderRadius: 12, padding: 14, color: C.ink, fontSize: 14, minHeight: 80, marginBottom: 20, outlineStyle: 'none' as any },

  catPill:      { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 12, borderWidth: 1, borderColor: C.hairline, backgroundColor: C.glassSoft },
  catPillActive:{ backgroundColor: C.indigo, borderColor: C.indigo },
  catPillTxt:   { fontSize: 13, color: C.ink2, fontWeight: '600' },
  saveNoteBtn:  { backgroundColor: C.indigoSoft, borderRadius: 14, height: 44, alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  saveNoteTxt:  { color: C.indigoInk, fontSize: 14, fontWeight: '700' },
  whatsappBtn:  { backgroundColor: 'rgba(74,140,123,0.12)', borderWidth: 1, borderColor: 'rgba(74,140,123,0.4)', borderRadius: 14, height: 46, alignItems: 'center', justifyContent: 'center', marginBottom: 10 },
  whatsappTxt:  { color: '#3A6E60', fontSize: 15, fontWeight: '700' },
  shareGroupBtn:{ backgroundColor: C.indigoSoft, borderWidth: 1, borderColor: 'rgba(109,91,208,0.35)', borderRadius: 14, height: 46, alignItems: 'center', justifyContent: 'center', marginBottom: 10 },
  shareGroupTxt:{ color: C.indigoInk, fontSize: 15, fontWeight: '700' },
  victoriaBtn:  { backgroundColor: C.gold, borderRadius: 14, height: 52, alignItems: 'center', justifyContent: 'center', ...GLASS_SHADOW },
  victoriaTxt:  { color: '#fff', fontSize: 16, fontWeight: '700' },

  // AI card — luminous glass
  aiCard:       { backgroundColor: C.glass, ...BLUR, borderRadius: 20, padding: 18, borderWidth: 1, borderColor: 'rgba(109,91,208,0.3)', ...GLASS_SHADOW },
  aiBtn:        { backgroundColor: C.indigoSoft, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 8, borderWidth: 1, borderColor: 'rgba(109,91,208,0.4)', alignItems: 'center', justifyContent: 'center' },
  aiBtnTxt:     { color: C.indigoInk, fontSize: 13, fontWeight: '700' },
});

// ─────────────────────────────────────────────────────────────
//  MOBILE STYLES  (unchanged from original)
// ─────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  container:          { flex: 1, backgroundColor: '#F8FAFC' },
  header:             { paddingHorizontal: 20, paddingVertical: 15, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#fff', marginTop: 30 },
  headerTitle:        { fontSize: 20, fontWeight: '800', color: '#1E293B' },
  headerUser:         { fontSize: 11, color: '#94A3B8', marginTop: 1 },
  spaceSelector:      { flexDirection: 'row', marginTop: 5, backgroundColor: '#F1F5F9', borderRadius: 8, padding: 2 },
  spaceBtn:           { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6 },
  spaceBtnActive:     { backgroundColor: '#1E293B' },
  spaceBtnPastor:     { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6 },
  spaceBtnPastorActive: { backgroundColor: '#7C3AED' },
  spaceText:          { fontSize: 12, fontWeight: '600', color: '#64748B' },
  addButton:          { backgroundColor: '#1E293B', width: 40, height: 40, borderRadius: 20, justifyContent: 'center', alignItems: 'center' },
  logoutButton:       { backgroundColor: '#F1F5F9', width: 40, height: 40, borderRadius: 20, justifyContent: 'center', alignItems: 'center' },
  tabsContainer:      { flexDirection: 'row', margin: 20, backgroundColor: '#E2E8F0', borderRadius: 12, padding: 4 },
  tab:                { flex: 1, paddingVertical: 10, alignItems: 'center', borderRadius: 10 },
  activeTab:          { backgroundColor: '#fff' },
  tabText:            { fontWeight: '600', color: '#64748B' },
  activeTabText:      { color: '#1E293B' },
  listContent:        { paddingHorizontal: 20, paddingBottom: 40 },
  emptyText:          { textAlign: 'center', marginTop: 50, color: '#94A3B8' },
  card:               { backgroundColor: '#fff', borderRadius: 16, padding: 20, marginBottom: 16, shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.05, shadowRadius: 8 },
  cardHeader:         { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 12 },
  categoryBadge:      { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  categoryText:       { fontSize: 10, fontWeight: '700', marginLeft: 4, textTransform: 'uppercase' },
  sharedBadge:        { flexDirection: 'row', alignItems: 'center', backgroundColor: '#F1F5F9', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  sharedText:         { fontSize: 10, fontWeight: '600', color: '#9D98AD', marginLeft: 4 },
  modeBadge:          { padding: 6, borderRadius: 20 },
  cardTitle:          { fontSize: 18, fontWeight: '700', color: '#1E293B', marginBottom: 6 },
  versePreview:       { fontSize: 13, color: '#64748B', marginBottom: 15 },
  quickWinBtn:        { flexDirection: 'row', alignItems: 'center', paddingTop: 10, borderTopWidth: 1, borderTopColor: '#F1F5F9' },
  quickWinText:       { color: '#64748B', fontSize: 12, marginLeft: 6, fontWeight: '600' },
  dashboardContainer: { marginBottom: 8 },
  statsRow:           { flexDirection: 'row', gap: 10, marginBottom: 16 },
  statCard:           { flex: 1, backgroundColor: '#fff', borderRadius: 12, padding: 14, borderLeftWidth: 3, shadowColor: '#000', shadowOpacity: 0.04, shadowRadius: 6 },
  statNumber:         { fontSize: 28, fontWeight: '800', color: '#1E293B' },
  statLabel:          { fontSize: 11, color: '#94A3B8', fontWeight: '600', marginTop: 2 },
  categoryBar:        { flexDirection: 'row', height: 10, borderRadius: 5, overflow: 'hidden', marginBottom: 8 },
  categoryBarSegment: { justifyContent: 'center', alignItems: 'center' },
  categoryBarLabel:   { fontSize: 8, color: '#fff', fontWeight: '700' },
  categoryLegend:     { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 16 },
  legendItem:         { flexDirection: 'row', alignItems: 'center', gap: 4 },
  legendDot:          { width: 8, height: 8, borderRadius: 4 },
  legendText:         { fontSize: 11, color: '#64748B' },
  crisisFilters:      { marginBottom: 16 },
  crisisChip:         { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20, borderWidth: 1.5, borderColor: '#E2E8F0', backgroundColor: '#fff', marginRight: 8 },
  crisisChipText:     { fontSize: 13, fontWeight: '600', color: '#9D98AD' },
  crisisChipCount:    { fontSize: 12, fontWeight: '700', color: '#94A3B8' },
  victoriaButton:     { backgroundColor: '#7C3AED', padding: 16, borderRadius: 12, flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 10, marginBottom: 4 },
  victoriaButtonText: { color: '#fff', fontWeight: '700', fontSize: 15 },
  trendModal:         { flex: 1, backgroundColor: '#F8FAFC' },
  trendModalHeader:   { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 24, backgroundColor: '#fff', borderBottomWidth: 1, borderBottomColor: '#E2E8F0' },
  trendModalTitle:    { fontSize: 20, fontWeight: '800', color: '#1E293B' },
  trendModalSubtitle: { fontSize: 12, color: '#7C3AED', fontWeight: '600', marginTop: 2 },
  trendLoadingBox:    { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 16 },
  trendLoadingText:   { color: '#7C3AED', fontWeight: '600' },
  trendContent:       { padding: 24 },
  trendStatsRow:      { flexDirection: 'row', gap: 10, marginBottom: 24 },
  trendStat:          { flex: 1, backgroundColor: '#fff', borderRadius: 12, padding: 14, borderWidth: 2, alignItems: 'center' },
  trendStatNum:       { fontSize: 26, fontWeight: '800' },
  trendStatLabel:     { fontSize: 11, color: '#94A3B8', fontWeight: '600', marginTop: 2, textAlign: 'center' },
  trendSection:       { backgroundColor: '#fff', borderRadius: 12, padding: 16, marginBottom: 16 },
  trendSectionTitle:  { fontSize: 11, fontWeight: '700', color: '#94A3B8', letterSpacing: 1, marginBottom: 10 },
  trendBody:          { fontSize: 15, color: '#9D98AD', lineHeight: 22 },
  recommendationRow:  { flexDirection: 'row', alignItems: 'flex-start', gap: 12, marginBottom: 12 },
  recommendationBullet: { width: 24, height: 24, borderRadius: 12, backgroundColor: '#7C3AED', justifyContent: 'center', alignItems: 'center' },
  recommendationBulletText: { color: '#fff', fontSize: 12, fontWeight: '700' },
  recommendationText: { flex: 1, fontSize: 14, color: '#9D98AD', lineHeight: 20 },
  pastoralVerse:      { backgroundColor: '#F5F3FF', borderRadius: 12, padding: 20, borderLeftWidth: 3, borderLeftColor: '#7C3AED' },
  pastoralVerseRef:   { fontSize: 14, fontWeight: '800', color: '#7C3AED' },
  pastoralVerseText:  { fontSize: 16, color: '#3B0764', fontStyle: 'italic', lineHeight: 24, marginTop: 8 },
  modalContainer:     { flex: 1, backgroundColor: '#F8FAFC' },
  modalHeader:        { padding: 20, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#fff', paddingTop: 50 },
  iconBtn:            { backgroundColor: '#EFF6FF', padding: 8, borderRadius: 20 },
  modalScroll:        { padding: 24 },
  modalTitle:         { fontSize: 24, fontWeight: '800', color: '#1E293B', textAlign: 'center', marginBottom: 20 },
  scriptureBox:       { backgroundColor: '#fff', padding: 24, borderRadius: 16, borderLeftWidth: 4, marginBottom: 24, shadowColor: '#000', shadowOpacity: 0.05, shadowRadius: 10 },
  scriptureRef:       { fontWeight: '700', fontSize: 14 },
  scriptureText:      { fontSize: 18, color: '#9D98AD', fontStyle: 'italic', lineHeight: 28, marginTop: 5 },
  meditationLabel:    { fontSize: 12, fontWeight: '700', color: '#94A3B8', marginBottom: 8, letterSpacing: 1 },
  meditationText:     { fontSize: 18, color: '#9D98AD', lineHeight: 30 },
  modalFooter:        { padding: 20, backgroundColor: '#fff', borderTopWidth: 1, borderTopColor: '#E2E8F0' },
  bigSuccessButton:   { backgroundColor: '#10B981', justifyContent: 'center', alignItems: 'center', padding: 18, borderRadius: 16 },
  bigButtonText:      { color: '#fff', fontSize: 18, fontWeight: '700' },
});
