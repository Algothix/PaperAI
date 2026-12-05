// Single source of truth for exam patterns, marking schemes, syllabi, and percentile/rank estimates.
// Pure ES module (no DOM/Firebase imports) so it can run in both browser and Node unit tests.

export const ESTIMATE_DISCLAIMER = "Estimated, based on previous-year trends. Not an official prediction.";

// Configurable JEE Advanced marking scheme (IITs publish paper-specific schemes in CBT instructions each year).
// Source: https://jeeadv.ac.in/ Information Brochure (last verified 2026)
// Standard recent-year pattern; edit values below to match a specific year's Paper 1 / Paper 2 rules.
export const JEE_ADVANCED_MARKING = {
  MCQ_SINGLE: { correct: 3, wrong: -1, skipped: 0 }, // TODO verify per-year Paper 1/2 (+3/-1 or +4/-1)
  MCQ_MULTIPLE: {
    full: 4,
    partial: true, // +4 all correct; +3 if 4 correct & 3 chosen; +2 if >=3 correct & 2 chosen; +1 if >=2 correct & 1 chosen
    wrong: -2, // -2 if any incorrect option chosen (some years use -1)
    skipped: 0,
  },
  NUMERICAL: { correct: 4, wrong: 0, skipped: 0 }, // TODO verify per-year integer vs numerical decimal (-1 vs 0)
};

export const EXAM_CONFIG = {
  jee: {
    key: "jee",
    label: "JEE Main & Adv",
    shortLabel: "JEE",
    colorToken: "jeeblue",
    subjects: ["Physics", "Chemistry", "Maths"],
    subjectSymbols: { Physics: "⚛", Chemistry: "⚗", Maths: "∑" },
    // Source: https://jeemain.nta.nic.in/ Information Bulletin (last verified 2026)
    // Section A: 20 MCQs (+4/-1); Section B: 5 mandatory Numerical Value Questions (+4/-1 since 2025 bulletin).
    // Full Paper: 75 questions, 300 marks, 180 minutes.
    timeMapSec: {
      15: 35 * 60,
      30: 60 * 60,
      60: 120 * 60,
      75: 180 * 60,
    },
    defaultDurationSec: 60 * 60,
    fullQuestionCount: 75,
    patterns: {
      main: {
        label: "JEE Main",
        // Source: https://jeemain.nta.nic.in/ Information Bulletin (last verified 2026)
        marking: {
          MCQ_SINGLE: { correct: 4, wrong: -1, skipped: 0 },
          MCQ_MULTIPLE: { correct: 4, wrong: -1, skipped: 0 },
          NUMERICAL: { correct: 4, wrong: -1, skipped: 0 },
        },
        numericTolerance: 0.05,
      },
      advanced: {
        label: "JEE Advanced",
        // Source: https://jeeadv.ac.in/ Information Brochure (last verified 2026)
        marking: JEE_ADVANCED_MARKING,
        numericTolerance: 0.05,
      },
    },
  },

  neet: {
    key: "neet",
    label: "NEET UG",
    shortLabel: "NEET",
    colorToken: "examred",
    subjects: ["Physics", "Chemistry", "Botany", "Zoology"],
    subjectSymbols: { Physics: "⚛", Chemistry: "⚗", Botany: "🌿", Zoology: "🧬" },
    // Source: https://neet.nta.nic.in/ Information Bulletin (last verified 2026)
    // 180 compulsory MCQs (45 Physics, 45 Chemistry, 45 Botany, 45 Zoology) = 720 marks.
    // Official duration is 180 mins (3 hours); existing generator used 200 mins from the earlier 200-Q pattern.
    timeMapSec: {
      20: 25 * 60,
      40: 45 * 60,
      90: 100 * 60,
      180: 180 * 60, // Official NTA 2025/2026 duration (180 compulsory Qs in 180 mins)
    },
    defaultDurationSec: 25 * 60,
    fullQuestionCount: 180,
    patterns: {
      default: {
        label: "NEET UG",
        marking: {
          MCQ_SINGLE: { correct: 4, wrong: -1, skipped: 0 },
        },
      },
    },
  },

  mhtcet: {
    key: "mhtcet",
    label: "MHT-CET",
    shortLabel: "MHT-CET",
    colorToken: "emerald",
    subjectsByGroup: {
      PCM: ["Physics", "Chemistry", "Maths"],
      PCB: ["Physics", "Chemistry", "Biology"],
    },
    subjectSymbols: { Physics: "⚛", Chemistry: "⚗", Maths: "∑", Biology: "🧬" },
    // Source: https://cetcell.mahacet.org/ MHT-CET Information Brochure (last verified 2026)
    // PCM: 150 Qs (50 Physics + 50 Chemistry at +1 each; 50 Maths at +2 each) = 200 marks, 180 mins.
    // CONTRADICTION FLAGGED: Existing mht-cet-generator.html uses 150 Qs for PCB too (150 marks),
    // whereas official MHT-CET PCB full paper has 200 Qs (50 Phy + 50 Chem + 100 Bio = 200 marks, 180 mins).
    // No negative marking in either PCM or PCB.
    timeMapSec: {
      20: 30 * 60,
      50: 45 * 60,
      100: 90 * 60,
      150: 180 * 60,
      200: 180 * 60,
    },
    defaultDurationSec: 30 * 60,
    fullQuestionCount: 150,
    fullPaperPattern: {
      150: {
        PCM: { Physics: 50, Chemistry: 50, Maths: 50, marks: { Physics: 50, Chemistry: 50, Maths: 100 }, totalMarks: 200 },
        PCB: { Physics: 50, Chemistry: 50, Biology: 50, marks: { Physics: 50, Chemistry: 50, Biology: 50 }, totalMarks: 150 },
      },
      200: {
        PCB: { Physics: 50, Chemistry: 50, Biology: 100, marks: { Physics: 50, Chemistry: 50, Biology: 100 }, totalMarks: 200 },
      },
    },
    patterns: {
      default: {
        label: "MHT-CET",
        marking: {
          MCQ_SINGLE: { correct: 1, wrong: 0, skipped: 0 },
        },
        subjectWeights: {
          Maths: 2,
          Physics: 1,
          Chemistry: 1,
          Biology: 1,
        },
      },
    },
  },
};

export const SYLLABUS = {
  jee: {
    11: {
      Physics: [
        "Basic Mathematics Tools", "Units and Dimensions", "Kinematics", "Newton's Laws of Motion",
        "Circular Motion", "Work, Energy & Power", "Centre of Mass, Momentum and Collision",
        "Rotational Motion", "Gravitation", "Mechanical Properties of Solids",
        "Mechanical Properties of Fluids", "Thermal Properties of Matter", "Thermodynamics",
        "Kinetic Theory of Gases", "Oscillations", "Waves",
      ],
      Chemistry: [
        "Some Basic Concepts of Chemistry", "Structure of Atom", "Quantum Numbers",
        "Periodic Properties", "Classification of Elements & Periodicity",
        "Chemical Bonding & Molecular Structure", "States of Matter", "Thermodynamics",
        "Chemical Equilibrium", "Ionic Equilibrium", "Redox Reactions", "Hydrogen",
        "The s-Block Elements", "The p-Block Elements (Group 13 & 14)",
        "IUPAC Nomenclature", "Organic Chemistry — Basic Principles", "Hydrocarbons",
        "Environmental Chemistry",
      ],
      Maths: [
        "Sets", "Logarithm", "Relations & Functions", "Trigonometric Functions",
        "Complex Numbers", "Quadratic Equations", "Linear Inequalities",
        "Permutations & Combinations", "Binomial Theorem", "Sequences & Series",
        "Straight Lines", "Conic Sections", "Introduction to 3D Geometry",
        "Limits & Derivatives", "Statistics", "Probability",
      ],
    },
    12: {
      Physics: [
        "Electric Charges & Fields", "Electrostatic Potential & Capacitance", "Current Electricity",
        "Moving Charges & Magnetism", "Magnetism & Matter", "Electromagnetic Induction",
        "Alternating Current", "Electromagnetic Waves", "Ray Optics & Optical Instruments",
        "Wave Optics", "Dual Nature of Radiation & Matter", "Atoms", "Nuclei",
        "Semiconductor Electronics",
      ],
      Chemistry: [
        "Solid State", "Solutions", "Electrochemistry", "Chemical Kinetics",
        "Surface Chemistry", "Isolation of Elements", "The p-Block Elements (Group 15–18)",
        "The d & f-Block Elements", "Coordination Compounds", "Haloalkanes & Haloarenes",
        "Alcohols, Phenols & Ethers", "Aldehydes, Ketones & Carboxylic Acids",
        "Amines", "Biomolecules", "Polymers", "Chemistry in Everyday Life",
      ],
      Maths: [
        "Relations & Functions", "Inverse Trigonometric Functions", "Matrices", "Determinants",
        "Continuity & Differentiability", "Application of Derivatives", "Integrals",
        "Application of Integrals", "Differential Equations", "Vector Algebra",
        "Three Dimensional Geometry", "Linear Programming", "Probability",
      ],
    },
  },

  neet: {
    "Class 11th": {
      Physics: [
        "Units and Measurements", "Motion in a Straight Line", "Motion in a Plane", "Laws of Motion",
        "Work, Energy and Power", "System of Particles and Rotational Motion", "Gravitation",
        "Mechanical Properties of Solids", "Mechanical Properties of Fluids", "Thermal Properties of Matter",
        "Thermodynamics", "Kinetic Theory", "Oscillations", "Waves",
      ],
      Chemistry: [
        "Some Basic Concepts of Chemistry", "Structure of Atom", "Classification of Elements and Periodicity",
        "Chemical Bonding and Molecular Structure", "Thermodynamics", "Equilibrium",
        "Redox Reactions", "Organic Chemistry: Basic Principles and Techniques", "Hydrocarbons",
      ],
      Botany: [
        "The Living World", "Biological Classification", "Plant Kingdom", "Morphology of Flowering Plants",
        "Anatomy of Flowering Plants", "Cell: The Unit of Life", "Biomolecules", "Cell Cycle and Cell Division",
        "Photosynthesis in Higher Plants", "Respiration in Plants", "Plant Growth and Development",
      ],
      Zoology: [
        "Animal Kingdom", "Structural Organisation in Animals", "Breathing and Exchange of Gases",
        "Body Fluids and Circulation", "Excretory Products and Their Elimination", "Locomotion and Movement",
        "Neural Control and Coordination", "Chemical Coordination and Integration",
      ],
    },
    "Class 12th": {
      Physics: [
        "Electric Charges and Fields", "Electrostatic Potential and Capacitance", "Current Electricity",
        "Moving Charges and Magnetism", "Magnetism and Matter", "Electromagnetic Induction",
        "Alternating Current", "Electromagnetic Waves", "Ray Optics and Optical Instruments",
        "Wave Optics", "Dual Nature of Radiation and Matter", "Atoms", "Nuclei", "Semiconductor Electronics",
      ],
      Chemistry: [
        "Solutions", "Electrochemistry", "Chemical Kinetics", "d- and f-Block Elements",
        "Coordination Compounds", "Haloalkanes and Haloarenes", "Alcohols, Phenols and Ethers",
        "Aldehydes, Ketones and Carboxylic Acids", "Amines", "Biomolecules",
      ],
      Botany: [
        "Sexual Reproduction in Flowering Plants", "Principles of Inheritance and Variation",
        "Molecular Basis of Inheritance", "Microbes in Human Welfare", "Biotechnology: Principles and Processes",
        "Biotechnology and its Applications", "Organisms and Populations", "Ecosystem", "Biodiversity and Conservation",
      ],
      Zoology: [
        "Human Reproduction", "Reproductive Health", "Evolution", "Human Health and Disease",
        "Biotechnology: Principles and Processes", "Biotechnology and its Applications",
      ],
    },
  },

  mhtcet: {
    "Class 11th": {
      Physics: [
        "Units and Measurements", "Mathematical Methods", "Motion in a Plane", "Laws of Motion",
        "Gravitation", "Mechanical Properties of Solids", "Thermal Properties of Matter",
        "Sound", "Optics", "Electrostatics", "Semiconductors",
        "Electric Current Through Conductors", "Magnetism", "Electromagnetic Waves and Communication System",
      ],
      Chemistry: [
        "Some Basic Concepts of Chemistry", "Introduction to Analytical Chemistry",
        "Some Analytical Techniques", "Structure of Atom", "Chemical Bonding",
        "Redox Reactions", "Modern Periodic Table", "Elements of Group 1 and 2",
        "Elements of Group 13, 14 and 15", "States of Matter", "Adsorption and Colloids",
        "Chemical Equilibrium", "Nuclear Chemistry and Radioactivity",
        "Basic Principles of Organic Chemistry", "Hydrocarbons", "Chemistry in Everyday Life",
      ],
      Maths: [
        "Complex Numbers", "Sequences and Series", "Permutations and Combination",
        "Methods of Induction and Binomial Theorem", "Sets and Relations", "Functions",
        "Limits", "Continuity", "Differentiation", "Angle and its Measurement",
        "Trigonometry - I", "Trigonometry - II", "Determinants and Matrices",
        "Straight Line", "Circle", "Conic Sections", "Measures of Dispersion", "Probability",
      ],
      Biology: [
        "Biomolecules", "Respiration and Energy Transfer", "Human Nutrition",
        "Excretion and Osmoregulation", "Kingdom Plantae", "Kingdom Animalia",
      ],
    },
    "Class 12th": {
      Physics: [
        "Rotational Dynamics", "Mechanical Properties of Fluids", "Kinetic Theory of Gases and Radiation",
        "Thermodynamics", "Oscillations", "Superposition of Waves", "Wave Optics",
        "Electrostatics", "Current Electricity", "Magnetic Fields due to Electric Current",
        "Magnetic Materials", "Electromagnetic Induction", "AC Circuits", "Dual Nature of Radiation and Matter",
        "Structure of Atoms and Nuclei", "Semiconductor Devices",
      ],
      Chemistry: [
        "Solid State", "Solutions", "Ionic Equilibria", "Chemical Thermodynamics",
        "Electrochemistry", "Chemical Kinetics", "Elements of Groups 16, 17 and 18",
        "Transition and Inner Transition Elements", "Coordination Compounds", "Halogen Derivatives",
        "Alcohols, Phenols and Ethers", "Aldehydes, Ketones and Carboxylic Acids", "Amines",
        "Biomolecules", "Introduction to Polymer Chemistry", "Green Chemistry and Nanochemistry",
      ],
      Maths: [
        "Mathematical Logic", "Matrices", "Trigonometric Functions", "Pair of Straight Lines",
        "Vectors", "Three Dimensional Geometry", "Line and Plane", "Linear Programming",
        "Differentiation", "Applications of Derivatives", "Indefinite Integration",
        "Definite Integration", "Application of Definite Integration", "Differential Equations",
        "Probability Distributions", "Binomial Distribution",
      ],
      Biology: [
        "Reproduction in Lower and Higher Plants", "Reproduction in Lower and Higher Animals",
        "Inheritance and Variation", "Molecular Basis of Inheritance", "Origin and Evolution of Life",
        "Plant Water Relation", "Plant Growth and Mineral Nutrition", "Respiration and Circulation",
        "Control and Coordination", "Human Health and Diseases", "Enhancement of Food Production",
        "Biotechnology", "Organisms and Populations", "Ecosystems and Energy Flow",
        "Biodiversity, Conservation and Environmental Issues",
      ],
    },
  },
};

// =========================================================================
// Piecewise-linear interpolation tables (scaled by % of max marks 0..100)
// =========================================================================

// JEE Main 2025 Marks (out of 300) -> Percentile & AIR
// Source: Consolidated 2025 JEE Main session data (takshilainstitute.in / collegedunia.com / jeemain.nta.nic.in)
const JEE_MAIN_TABLE = [
  { pct: 0, percentile: 10.0, rank: 1350000 },
  { pct: 10.0, percentile: 55.0, rank: 630000 },   // ~30/300
  { pct: 16.7, percentile: 70.0, rank: 420000 },   // ~50/300
  { pct: 23.3, percentile: 80.0, rank: 280000 },   // ~70/300
  { pct: 33.3, percentile: 90.0, rank: 140000 },   // ~100/300
  { pct: 43.3, percentile: 95.0, rank: 70000 },    // ~130/300
  { pct: 53.3, percentile: 98.5, rank: 21000 },    // ~160/300
  { pct: 63.3, percentile: 99.5, rank: 7500 },     // ~190/300
  { pct: 70.0, percentile: 99.8, rank: 3000 },     // ~210/300
  { pct: 76.7, percentile: 99.9, rank: 1500 },     // ~230/300
  { pct: 83.3, percentile: 99.97, rank: 450 },     // ~250/300
  { pct: 90.0, percentile: 99.99, rank: 150 },     // ~270/300
  { pct: 93.3, percentile: 99.995, rank: 70 },     // ~280/300
  { pct: 96.7, percentile: 99.999, rank: 15 },     // ~290/300
  { pct: 100.0, percentile: 100.0, rank: 1 },      // 300/300
];

// JEE Advanced 2024-2025 CRL Marks (out of 360) -> Approximate AIR & Percentile
// Source: Consolidated 2024/2025 JEE Advanced CRL rank vs marks (jeeadv.ac.in / esaral.com)
const JEE_ADV_TABLE = [
  { pct: 0, percentile: 5.0, rank: 170000 },
  { pct: 18.0, percentile: 75.0, rank: 28000 },    // ~65/360
  { pct: 25.0, percentile: 85.0, rank: 14000 },    // ~90/360
  { pct: 30.5, percentile: 90.0, rank: 9500 },     // ~110/360
  { pct: 38.9, percentile: 95.0, rank: 4800 },     // ~140/360
  { pct: 45.8, percentile: 97.5, rank: 2800 },     // ~165/360
  { pct: 54.2, percentile: 98.8, rank: 1400 },     // ~195/360
  { pct: 61.1, percentile: 99.4, rank: 800 },      // ~220/360
  { pct: 69.4, percentile: 99.7, rank: 400 },      // ~250/360
  { pct: 77.8, percentile: 99.94, rank: 100 },     // ~280/360
  { pct: 88.9, percentile: 99.994, rank: 10 },     // ~320/360
  { pct: 100.0, percentile: 100.0, rank: 1 },
];

// NEET UG 2024-2025 Marks (out of 720, ~23L candidates) -> Percentile & AIR
// Source: Consolidated 2024/2025 NEET UG trends (collegedunia.com / shiksha.com)
const NEET_TABLE = [
  { pct: 0, percentile: 5.0, rank: 2200000 },
  { pct: 22.2, percentile: 50.0, rank: 1150000 },  // ~160/720
  { pct: 34.7, percentile: 65.0, rank: 800000 },   // ~250/720
  { pct: 48.6, percentile: 76.0, rank: 550000 },   // ~350/720
  { pct: 55.6, percentile: 82.0, rank: 410000 },   // ~400/720
  { pct: 62.5, percentile: 87.5, rank: 285000 },   // ~450/720
  { pct: 69.4, percentile: 91.5, rank: 195000 },   // ~500/720
  { pct: 73.6, percentile: 94.0, rank: 138000 },   // ~530/720
  { pct: 77.8, percentile: 96.5, rank: 80000 },    // ~560/720
  { pct: 81.9, percentile: 98.0, rank: 45000 },    // ~590/720
  { pct: 86.1, percentile: 99.1, rank: 21000 },    // ~620/720
  { pct: 90.3, percentile: 99.65, rank: 7500 },    // ~650/720
  { pct: 94.4, percentile: 99.93, rank: 1500 },    // ~680/720
  { pct: 97.2, percentile: 99.985, rank: 300 },    // ~700/720
  { pct: 99.3, percentile: 99.998, rank: 40 },     // ~715/720
  { pct: 100.0, percentile: 100.0, rank: 1 },
];

// MHT-CET 2024-2025 Marks (out of 200) -> Percentile (State CET Cell publishes percentile, no AIR)
// Source: Consolidated 2024/2025 MHT-CET PCM/PCB trends (shiksha.com / canvasclasses.in / mahacet.org)
const MHTCET_PCM_TABLE = [
  { pct: 0, percentile: 10.0 },
  { pct: 15.0, percentile: 48.0 },   // ~30/200
  { pct: 25.0, percentile: 65.0 },   // ~50/200
  { pct: 35.0, percentile: 80.0 },   // ~70/200
  { pct: 42.5, percentile: 89.5 },   // ~85/200
  { pct: 50.0, percentile: 94.0 },   // ~100/200
  { pct: 57.5, percentile: 96.8 },   // ~115/200
  { pct: 65.0, percentile: 98.4 },   // ~130/200
  { pct: 70.0, percentile: 99.1 },   // ~140/200
  { pct: 80.0, percentile: 99.65 },  // ~160/200
  { pct: 90.0, percentile: 99.93 },  // ~180/200
  { pct: 100.0, percentile: 100.0 },
];

const MHTCET_PCB_TABLE = [
  { pct: 0, percentile: 10.0 },
  { pct: 15.0, percentile: 45.0 },
  { pct: 25.0, percentile: 62.0 },
  { pct: 37.5, percentile: 79.0 },   // ~75/200
  { pct: 45.0, percentile: 88.0 },   // ~90/200
  { pct: 52.5, percentile: 93.8 },   // ~105/200
  { pct: 60.0, percentile: 97.2 },   // ~120/200
  { pct: 67.5, percentile: 98.9 },   // ~135/200
  { pct: 75.0, percentile: 99.6 },   // ~150/200
  { pct: 82.5, percentile: 99.92 },  // ~165/200
  { pct: 90.0, percentile: 99.98 },
  { pct: 100.0, percentile: 100.0 },
];

function interpolate(table, pctValue, field) {
  const pct = Math.max(0, Math.min(100, Number(pctValue) || 0));
  if (pct <= table[0].pct) return table[0][field];
  if (pct >= table[table.length - 1].pct) return table[table.length - 1][field];

  for (let i = 0; i < table.length - 1; i++) {
    const a = table[i];
    const b = table[i + 1];
    if (pct >= a.pct && pct <= b.pct) {
      const span = b.pct - a.pct || 1;
      const t = (pct - a.pct) / span;
      return a[field] + t * (b[field] - a[field]);
    }
  }
  return table[table.length - 1][field];
}

// Legacy fallback curve (preserved from jee-generator.html)
export function fallbackScoreToPercentile(pct) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  if (p >= 95) return 99.97;
  if (p >= 90) return 99.90;
  if (p >= 85) return 99.80;
  if (p >= 80) return 99.70;
  if (p >= 75) return 99.55;
  if (p >= 70) return 99.35;
  if (p >= 67) return 99.15;
  if (p >= 63) return 98.95;
  if (p >= 60) return 98.70;
  if (p >= 57) return 98.30;
  if (p >= 53) return 97.90;
  if (p >= 50) return 97.40;
  if (p >= 47) return 96.80;
  if (p >= 43) return 96.00;
  if (p >= 40) return 95.00;
  if (p >= 37) return 93.50;
  if (p >= 33) return 91.50;
  if (p >= 30) return 89.50;
  if (p >= 25) return 86.00;
  if (p >= 20) return 81.00;
  if (p >= 15) return 75.00;
  if (p >= 10) return 68.00;
  if (p >= 5) return 58.00;
  return Number(Math.max(10, p * 10).toFixed(2));
}

// Legacy fallback curve (preserved from mht-cet-generator.html)
export function fallbackMhtCetPercentile(pct) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  if (p >= 95) return 99.98;
  if (p >= 90) return 99.90;
  if (p >= 85) return 99.75;
  if (p >= 80) return 99.55;
  if (p >= 75) return 99.30;
  if (p >= 70) return 98.90;
  if (p >= 65) return 98.30;
  if (p >= 60) return 97.50;
  if (p >= 55) return 96.50;
  if (p >= 50) return 95.20;
  if (p >= 45) return 93.50;
  if (p >= 40) return 91.50;
  if (p >= 35) return 89.00;
  if (p >= 30) return 86.00;
  if (p >= 25) return 82.00;
  if (p >= 20) return 77.00;
  if (p >= 15) return 70.00;
  if (p >= 10) return 62.00;
  if (p >= 5) return 52.00;
  return Number(Math.max(10, p * 8).toFixed(2));
}

/**
 * Estimate percentile and approximate All India Rank from previous-year trend curves.
 */
export function estimatePercentileAndRank(examKey, { score, maxMarks, paper = "main", group = "PCM", difficultyIndex = 0 } = {}) {
  const rawPct = maxMarks > 0 ? Math.max(0, Math.min(100, (score / maxMarks) * 100)) : 0;
  const diffScale = examKey === "mhtcet" ? 7 : 8;
  const adjustedPct = Math.max(0, Math.min(100, rawPct + (Number(difficultyIndex) || 0) * diffScale));

  let table = null;
  let hasRank = true;

  if (examKey === "jee") {
    table = paper === "advanced" ? JEE_ADV_TABLE : JEE_MAIN_TABLE;
  } else if (examKey === "neet") {
    table = NEET_TABLE;
  } else if (examKey === "mhtcet") {
    table = group === "PCB" ? MHTCET_PCB_TABLE : MHTCET_PCM_TABLE;
    hasRank = false;
  }

  let percentileEst;
  let rankEst = null;

  if (table) {
    percentileEst = Number(interpolate(table, adjustedPct, "percentile").toFixed(2));
    if (hasRank) {
      rankEst = Math.max(1, Math.round(interpolate(table, adjustedPct, "rank")));
    }
  } else {
    percentileEst = examKey === "mhtcet"
      ? fallbackMhtCetPercentile(adjustedPct)
      : fallbackScoreToPercentile(adjustedPct);
  }

  return {
    percentileEst,
    rankEst,
    adjustedPct: Number(adjustedPct.toFixed(2)),
    disclaimer: ESTIMATE_DISCLAIMER,
  };
}

/**
 * Stretch goal: Compute Paper AI community percentile from stats/{exam} bucket histogram.
 * Returns null if fewer than 30 attempts exist.
 * Histogram uses 20 buckets of 5% width: buckets[0..19].
 */
export function computePaperAIPercentile(statsDoc, scorePct) {
  if (!statsDoc || !Array.isArray(statsDoc.buckets)) return null;
  const total = Number(statsDoc.totalAttempts) || statsDoc.buckets.reduce((s, n) => s + (Number(n) || 0), 0);
  if (total < 30) return null;

  const pct = Math.max(0, Math.min(100, Number(scorePct) || 0));
  const bucketIdx = Math.min(19, Math.floor(pct / 5));
  let belowOrEqual = 0;
  for (let i = 0; i < bucketIdx; i++) {
    belowOrEqual += Number(statsDoc.buckets[i]) || 0;
  }
  // Interpolate halfway through the current 5% bucket
  const currentBucketCount = Number(statsDoc.buckets[bucketIdx]) || 0;
  const fractionInBucket = (pct - bucketIdx * 5) / 5;
  belowOrEqual += currentBucketCount * Math.max(0.1, fractionInBucket);

  return Number(Math.min(99.99, Math.max(1, (belowOrEqual / total) * 100)).toFixed(2));
}

export function getExamDurationSec(examKey, numQuestions) {
  const cfg = EXAM_CONFIG[examKey];
  if (!cfg) return 3600;
  return cfg.timeMapSec[Number(numQuestions)] || cfg.defaultDurationSec || 3600;
}

export function getExamBenchmarkSecPerQ(examKey, numQuestions, totalDurationSec = null) {
  const count = Number(numQuestions) || 1;
  const dur = totalDurationSec || getExamDurationSec(examKey, count);
  return Math.max(1, Math.round(dur / count));
}
