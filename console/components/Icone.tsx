// Icônes Lucide aux noms de la planche (lucide 0.460.0, comme docs/ecrans).
// Ajouter ici toute icône nouvelle : le registre explicite garde le paquet léger.
import {
  Activity, AlertTriangle, Archive, ArrowLeft, ArrowRight, Bell, BookOpen, Braces, Check, ChevronDown, ChevronRight, ChevronsUpDown,
  CircleCheck, CircleHelp, CircleX, Clock, Copy, FileCheck, GitBranch, KeyRound, LayoutDashboard, Link2, Loader, Lock, LogOut,
  MessageSquare, Network, PanelLeftClose, PenLine, Plus, RefreshCw, Rocket, ScrollText, Search, Server, Settings, Shield, ShieldCheck,
  Smartphone, Terminal, Trash2, Usb, Users, X, Zap, ChartLine, Fingerprint, Unplug, Plug, Ban, Hourglass, ListChecks,
  List, Filter, Download, Eye, ExternalLink, Info, Play, CircleDot, Power, Hash, Calendar, User, Monitor, Laptop, Container, Box, Link, Unlink, Undo2, Pencil, Sparkles, EyeOff,
  FlaskConical, Bug, History, CalendarClock, Bot, Wallet,
  RotateCcw, LayoutPanelLeft, House, Menu, Layers, CloudOff, Pause, LoaderCircle, ScanFace, OctagonX, RadioTower, CircleDashed, DoorClosed, FileX, FileCode, FileCode2, Timer, ArrowUpRight, Hand, TriangleAlert, CircleAlert, PlugZap, Sun, Moon, LifeBuoy, PanelLeftOpen, SunMoon, Keyboard, Send, Globe,
  ZoomOut, ChevronLeft, Heart, Ellipsis, Clock3,
  Minus, Scan, Maximize2, CreditCard, Cloud, Database, Workflow, Cpu, Github, Pin, QrCode, Rss, Webhook, Gift, Receipt, Printer, Table, FileJson, DoorOpen, Building2,
  UserCog, MessageSquareText, Inbox,
  CheckCheck, BadgeCheck, ShieldAlert, GitCompare, ClipboardCheck,
  MonitorSmartphone, FileSignature, Tag, MessageSquarePlus,
  type LucideIcon,
} from "lucide-react";

const REGISTRE: Record<string, LucideIcon> = {
  activity: Activity, "alert-triangle": AlertTriangle, archive: Archive, "arrow-left": ArrowLeft, "arrow-right": ArrowRight, bell: Bell,
  "book-open": BookOpen, braces: Braces, check: Check, "chevron-down": ChevronDown, "chevron-right": ChevronRight, "chevrons-up-down": ChevronsUpDown,
  "circle-check": CircleCheck, "circle-help": CircleHelp, "circle-x": CircleX, clock: Clock, copy: Copy, "file-check": FileCheck, "git-branch": GitBranch,
  "key-round": KeyRound, "layout-dashboard": LayoutDashboard, "link-2": Link2, loader: Loader, lock: Lock, "log-out": LogOut,
  "message-square": MessageSquare, network: Network, "panel-left-close": PanelLeftClose, "pen-line": PenLine, plus: Plus, "refresh-cw": RefreshCw,
  rocket: Rocket, "scroll-text": ScrollText, search: Search, server: Server, settings: Settings, shield: Shield, "shield-check": ShieldCheck,
  smartphone: Smartphone, terminal: Terminal, "trash-2": Trash2, usb: Usb, users: Users, x: X, zap: Zap, "chart-line": ChartLine,
  fingerprint: Fingerprint, unplug: Unplug, plug: Plug, ban: Ban, hourglass: Hourglass, "list-checks": ListChecks,
  list: List, filter: Filter, download: Download, eye: Eye, "external-link": ExternalLink, info: Info, play: Play, "circle-dot": CircleDot,
  power: Power, hash: Hash, calendar: Calendar, user: User, monitor: Monitor, laptop: Laptop, container: Container, box: Box, link: Link,
  unlink: Unlink, "undo-2": Undo2, pencil: Pencil, sparkles: Sparkles, "eye-off": EyeOff,
  "rotate-ccw": RotateCcw, "layout-panel-left": LayoutPanelLeft, "house": House, "menu": Menu, "layers": Layers, "cloud-off": CloudOff, "pause": Pause, "loader-circle": LoaderCircle, "scan-face": ScanFace, "octagon-x": OctagonX, "radio-tower": RadioTower, "circle-dashed": CircleDashed, "door-closed": DoorClosed, "file-x": FileX, "file-code": FileCode, "file-code-2": FileCode2, "timer": Timer, "arrow-up-right": ArrowUpRight, "hand": Hand, "triangle-alert": TriangleAlert, "circle-alert": CircleAlert, "plug-zap": PlugZap, "sun": Sun, "moon": Moon, "life-buoy": LifeBuoy, "panel-left-open": PanelLeftOpen, "sun-moon": SunMoon, "keyboard": Keyboard, "send": Send, "globe": Globe,
  "zoom-out": ZoomOut, "chevron-left": ChevronLeft, "heart": Heart, "ellipsis": Ellipsis, "clock3": Clock3,
  "flask-conical": FlaskConical, bug: Bug, history: History, "calendar-clock": CalendarClock, bot: Bot, wallet: Wallet,
  // Écrans fidèles, partie B (espace d'un projet)
  "clock-3": Clock3, minus: Minus, scan: Scan, "maximize-2": Maximize2,
  "credit-card": CreditCard, cloud: Cloud, database: Database, workflow: Workflow, cpu: Cpu, github: Github, pin: Pin,
  // App mobile : lier un téléphone (C:appareil-ajout)
  "qr-code": QrCode,
  // Site public : page /statut (abonnement)
  rss: Rss, webhook: Webhook,
  // Site public : inscription (« Ce que vous obtenez »)
  gift: Gift,
  // Facturation (lot C) : factures, impression
  receipt: Receipt, printer: Printer,
  // Cycle de vie (lot D) : export de l'Activité, réouverture de l'espace
  table: Table, "file-json": FileJson, "door-open": DoorOpen,
  // Authentification unique (lot F) : fournisseur d'identité de l'entreprise
  "building-2": Building2,
  // Lot H : provisionnement SCIM, alertes par SMS, file d'envoi de l'agent
  "user-cog": UserCog, "message-square-text": MessageSquareText, inbox: Inbox,
  // Lot K : dérive (écart à l'état signé, attestation de l'agent, acceptation) et conformité
  "check-check": CheckCheck, "badge-check": BadgeCheck, "shield-alert": ShieldAlert, "git-compare": GitCompare, "clipboard-check": ClipboardCheck,
  "monitor-smartphone": MonitorSmartphone, "file-signature": FileSignature, tag: Tag, "message-square-plus": MessageSquarePlus,
};

export function Icone({ nom, className }: { nom: string; className?: string }) {
  const I = REGISTRE[nom];
  if (!I) {
    if (process.env.NODE_ENV !== "production") console.warn(`Icône absente du registre : ${nom}`);
    return null;
  }
  // lucide-react pose déjà « lucide lucide-<nom> » : les règles .ech svg.lucide de la planche s'appliquent.
  return <I className={className} aria-hidden="true" />;
}
