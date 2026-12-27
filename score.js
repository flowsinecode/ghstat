/* gh//stat benchmark. Pure functions, no DOM. */
(function (global) {
  'use strict';

  var CAPS = {
    followers: 50000,
    stars: 250000,
    contributions: 2500,
    activeDays: 200,
    repos: 300,
    languages: 6
  };

  var WEIGHTS = {
    followers: 20,
    stars: 25,
    contributions: 20,
    consistency: 15,
    repos: 10,
    languages: 10
  };

  var GRADES = [
    { min: 90, grade: 'A+', title: 'LEGENDARY MAINTAINER', tone: 's' },
    { min: 82, grade: 'A',  title: 'CORE MAINTAINER',      tone: 's' },
    { min: 74, grade: 'A-', title: 'SENIOR CONTRIBUTOR',   tone: 's' },
    { min: 66, grade: 'B+', title: 'TRUSTED CONTRIBUTOR',  tone: 'a' },
    { min: 58, grade: 'B',  title: 'ACTIVE DEVELOPER',     tone: 'a' },
    { min: 50, grade: 'B-', title: 'STEADY BUILDER',       tone: 'a' },
    { min: 42, grade: 'C+', title: 'RISING DEVELOPER',     tone: 'b' },
    { min: 34, grade: 'C',  title: 'JUNIOR CONTRIBUTOR',   tone: 'b' },
    { min: 25, grade: 'C-', title: 'NEWCOMER',             tone: 'b' },
    { min: 15, grade: 'D',  title: 'FIRST COMMITS',        tone: 'c' },
    { min: 0,  grade: 'F',  title: 'LURKER',               tone: 'd' }
  ];

  function logPoints(value, cap) {
    var v = Math.max(0, Number(value) || 0);
    if (v <= 0) return 0;
    return Math.min(100, (Math.log10(1 + v) / Math.log10(1 + cap)) * 100);
  }

  function linearPoints(value, cap) {
    var v = Math.max(0, Number(value) || 0);
    return Math.min(100, (v / cap) * 100);
  }

  function gradeFor(score) {
    for (var i = 0; i < GRADES.length; i++) {
      if (score >= GRADES[i].min) return GRADES[i];
    }
    return GRADES[GRADES.length - 1];
  }

  function compute(input) {
    var isOrg = input.type === 'Organization';
    var hasContrib = !isOrg && input.contributions != null && input.activeDays != null;

    var factors = [
      { key: 'followers', label: 'Followers', weight: WEIGHTS.followers, raw: input.followers,
        points: logPoints(input.followers, CAPS.followers) },
      { key: 'stars', label: 'Total stars', weight: WEIGHTS.stars, raw: input.totalStars,
        points: logPoints(input.totalStars, CAPS.stars) },
      { key: 'contributions', label: 'Contributions (1y)', weight: WEIGHTS.contributions,
        raw: hasContrib ? input.contributions : null,
        points: hasContrib ? logPoints(input.contributions, CAPS.contributions) : null },
      { key: 'consistency', label: 'Active days (1y)', weight: WEIGHTS.consistency,
        raw: hasContrib ? input.activeDays : null,
        points: hasContrib ? linearPoints(input.activeDays, CAPS.activeDays) : null },
      { key: 'repos', label: 'Public repos', weight: WEIGHTS.repos, raw: input.publicRepos,
        points: logPoints(input.publicRepos, CAPS.repos) },
      { key: 'languages', label: 'Language range', weight: WEIGHTS.languages, raw: input.languages,
        points: linearPoints(input.languages, CAPS.languages) }
    ];

    var totalWeight = 0;
    var weighted = 0;
    for (var i = 0; i < factors.length; i++) {
      var f = factors[i];
      f.available = f.points != null;
      if (!f.available) { f.points = 0; continue; }
      totalWeight += f.weight;
      weighted += f.points * f.weight;
    }

    var score = totalWeight > 0 ? weighted / totalWeight : 0;
    var g = gradeFor(score);

    return {
      score: Math.round(score * 10) / 10,
      grade: g.grade,
      title: g.title,
      tone: g.tone,
      factors: factors,
      totalWeight: totalWeight,
      hasContrib: hasContrib,
      isOrg: isOrg
    };
  }

  global.GhBench = {
    compute: compute,
    gradeFor: gradeFor,
    CAPS: CAPS,
    WEIGHTS: WEIGHTS
  };
})(typeof window !== 'undefined' ? window : globalThis);
