// app.js — واجهة موقع المراجعة (Hash routing)
(function () {
  const DATA = window.STUDY_DATA;
  const app = document.getElementById('app');
  const PROG_KEY = 'study2as-progress-v1';
  const LEVEL_LABEL = { easy: 'سهل', medium: 'متوسط', hard: 'صعب' };

  let progress = {};
  try {
    progress = JSON.parse(localStorage.getItem(PROG_KEY) || '{}') || {};
  } catch (e) {
    progress = {};
  }

  function saveProgress() {
    try {
      localStorage.setItem(PROG_KEY, JSON.stringify(progress));
    } catch (e) {
      /* تجاهل */
    }
  }

  function lessonKey(subjectId, lessonId) {
    return subjectId + '/' + lessonId;
  }

  function isDone(subjectId, lessonId) {
    return Boolean(progress[lessonKey(subjectId, lessonId)]);
  }

  function doneCount(subject) {
    return subject.lessons.filter(function (l) {
      return isDone(subject.id, l.id);
    }).length;
  }

  function findSubject(id) {
    return DATA.subjects.find(function (s) {
      return s.id === id;
    });
  }

  function allDone() {
    const total = DATA.subjects.reduce(function (n, s) {
      return n + s.lessons.length;
    }, 0);
    const done = DATA.subjects.reduce(function (n, s) {
      return n + doneCount(s);
    }, 0);
    return { total: total, done: done };
  }

  // ---------- الصفحة الرئيسية ----------
  function renderHome() {
    const p = allDone();
    const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;

    const subjectCards = DATA.subjects
      .map(function (s) {
        const d = doneCount(s);
        const total = s.lessons.length;
        const w = Math.round((d / total) * 100);
        return (
          '<a class="subj-card" href="#/s/' +
          s.id +
          '" style="--c:' +
          s.color +
          '">' +
          '<span class="subj-icon">' +
          s.icon +
          '</span>' +
          '<h3>' +
          s.name +
          '</h3>' +
          '<p>' +
          s.desc +
          '</p>' +
          '<div class="pbar"><i style="width:' +
          w +
          '%"></i></div>' +
          '<div class="subj-meta"><span>' +
          total +
          ' دروس</span><span>' +
          d +
          '/' +
          total +
          ' مكتمل</span></div>' +
          '</a>'
        );
      })
      .join('');

    const weeks = DATA.weeks
      .map(function (wk) {
        return (
          '<div class="week"><h4>' +
          wk.w +
          '</h4><ul>' +
          wk.items
            .map(function (it) {
              return '<li>' + it + '</li>';
            })
            .join('') +
          '</ul></div>'
        );
      })
      .join('');

    app.innerHTML =
      '<section class="hero">' +
      '<h1>مراجعة الفصل الثاني — السنة الثانية ثانوي</h1>' +
      '<p>دروس ملخّصة وتمارين مرتّبة من السهل إلى الصعب مع الحلول، وفق المنهاج الجزائري. خطّة مراجعة على 4 أسابيع (مهلة شهر).</p>' +
      '<div class="hero-chips">' +
      '<span class="chip">شعبة علوم تجريبية</span>' +
      '<span class="chip">5 مواد</span>' +
      '<span class="chip">' +
      p.total +
      ' درساً</span>' +
      '<span class="chip">تم إنجاز ' +
      p.done +
      '/' +
      p.total +
      ' (' +
      pct +
      '%)</span>' +
      '</div>' +
      '</section>' +
      '<div class="sec-title"><h2>المواد</h2><span class="note">اختر مادة وابدأ بنص الدرس ثم التمارين</span></div>' +
      '<section class="subjects">' +
      subjectCards +
      '</section>' +
      '<div class="sec-title"><h2>خطة المراجعة — 4 أسابيع</h2><span class="note">وزّع الدروس على الشهر</span></div>' +
      '<section class="weeks">' +
      weeks +
      '</section>';
  }

  // ---------- صفحة المادة ----------
  function renderSubject(subject) {
    if (!subject) return renderNotFound();
    const d = doneCount(subject);
    const rows = subject.lessons
      .map(function (l, i) {
        const done = isDone(subject.id, l.id);
        return (
          '<a class="lesson-row" href="#/l/' +
          subject.id +
          '/' +
          l.id +
          '" style="--c:' +
          subject.color +
          '">' +
          '<span class="lesson-num">' +
          (i + 1) +
          '</span>' +
          '<span class="lesson-info"><strong>' +
          l.title +
          '</strong><span>' +
          l.tag +
          ' · ' +
          l.exercises.length +
          ' تمارين (سهل ← صعب)</span></span>' +
          '<span class="lesson-state' +
          (done ? ' ok' : '') +
          '">' +
          (done ? '✓ تم' : 'لم يُنجز') +
          '</span>' +
          '</a>'
        );
      })
      .join('');

    app.innerHTML =
      '<nav class="crumb"><a href="#/">الرئيسية</a><span>‹</span><span>' +
      subject.name +
      '</span></nav>' +
      '<header class="page-head" style="--c:' +
      subject.color +
      '">' +
      '<span class="subj-icon">' +
      subject.icon +
      '</span>' +
      '<div><h1>' +
      subject.name +
      '</h1><p>' +
      subject.desc +
      '</p></div>' +
      '</header>' +
      '<div class="sec-title"><h2>الدروس</h2><span class="note">' +
      d +
      '/' +
      subject.lessons.length +
      ' مكتمل</span></div>' +
      '<section class="lessons">' +
      rows +
      '</section>';
  }

  // ---------- صفحة الدرس ----------
  function renderLesson(subject, lesson) {
    if (!subject || !lesson) return renderNotFound();
    const index = subject.lessons.indexOf(lesson);
    const prev = subject.lessons[index - 1];
    const next = subject.lessons[index + 1];
    const done = isDone(subject.id, lesson.id);

    const bodyHtml = lesson.body
      .map(function (sec) {
        return '<h2>' + sec.h + '</h2>' + sec.p;
      })
      .join('');

    const exHtml = lesson.exercises
      .map(function (ex, i) {
        return (
          '<article class="ex ' +
          ex.level +
          '">' +
          '<div class="ex-head">' +
          '<span class="badge ' +
          ex.level +
          '">' +
          LEVEL_LABEL[ex.level] +
          '</span>' +
          '<span class="ex-num">التمرين ' +
          (i + 1) +
          ' من ' +
          lesson.exercises.length +
          '</span>' +
          '</div>' +
          '<div class="ex-q">' +
          ex.q +
          '</div>' +
          '<button class="btn ex-btn" type="button" data-sol>أظهر الحل</button>' +
          '<div class="ex-sol" hidden><div class="ex-sol-title">الحل</div>' +
          ex.sol +
          '</div>' +
          '</article>'
        );
      })
      .join('');

    const pager =
      '<div class="pager">' +
      (prev
        ? '<a class="btn" href="#/l/' +
          subject.id +
          '/' +
          prev.id +
          '">→ الدرس السابق</a>'
        : '') +
      (next
        ? '<a class="btn" href="#/l/' +
          subject.id +
          '/' +
          next.id +
          '">الدرس التالي ←</a>'
        : '') +
      '</div>';

    app.innerHTML =
      '<nav class="crumb"><a href="#/">الرئيسية</a><span>‹</span><a href="#/s/' +
      subject.id +
      '">' +
      subject.name +
      '</a><span>‹</span><span>' +
      lesson.title +
      '</span></nav>' +
      '<header class="lesson-head">' +
      '<h1 style="margin:0;font-size:clamp(20px,3.6vw,26px);line-height:1.4">' +
      lesson.title +
      '</h1>' +
      '<div class="meta-chips">' +
      '<span class="meta-chip">' +
      subject.icon +
      ' ' +
      subject.name +
      '</span>' +
      '<span class="meta-chip">' +
      lesson.tag +
      '</span>' +
      '<span class="meta-chip">الفصل الثاني</span>' +
      '<span class="meta-chip">الدرس ' +
      (index + 1) +
      ' من ' +
      subject.lessons.length +
      '</span>' +
      '</div>' +
      '</header>' +
      '<div class="summary-box" style="--c:' +
      subject.color +
      '"><strong>ملخص الدرس:</strong> ' +
      lesson.intro +
      '</div>' +
      '<article class="lesson-body" style="--c:' +
      subject.color +
      '">' +
      bodyHtml +
      '</article>' +
      '<section class="ex-wrap">' +
      '<h2>✍️ تمارين</h2>' +
      '<p class="ex-hint">التمارين مرتّبة من السهل إلى الصعب. حاول الحل بنفسك قبل إظهار الجواب.</p>' +
      exHtml +
      '</section>' +
      '<div class="lesson-foot">' +
      '<button id="doneBtn" class="btn ' +
      (done ? 'done' : 'primary') +
      '" type="button" data-done="' +
      subject.id +
      '/' +
      lesson.id +
      '">' +
      (done ? '✓ تمّت مراجعة هذا الدرس' : 'علّم الدرس كمُنجَز') +
      '</button>' +
      pager +
      '</div>';
  }

  function renderNotFound() {
    app.innerHTML =
      '<div class="page-head"><div><h1>الصفحة غير موجودة</h1><p>الرابط غير صحيح.</p></div></div>' +
      '<a class="btn primary" href="#/">العودة إلى الرئيسية</a>';
  }

  // ---------- التوجيه والحدث ----------
  function route() {
    const raw = (location.hash || '#/').replace(/^#\/?/, '');
    const parts = raw.split('/').filter(Boolean);
    window.scrollTo(0, 0);

    if (parts[0] === 's' && parts[1]) {
      return renderSubject(findSubject(parts[1]));
    }
    if (parts[0] === 'l' && parts[1] && parts[2]) {
      const subject = findSubject(parts[1]);
      const lesson =
        subject &&
        subject.lessons.find(function (l) {
          return l.id === parts[2];
        });
      return renderLesson(subject, lesson);
    }
    renderHome();
  }

  app.addEventListener('click', function (ev) {
    const solBtn = ev.target.closest('[data-sol]');
    if (solBtn) {
      const card = solBtn.closest('.ex');
      const sol = card.querySelector('.ex-sol');
      const open = !sol.hidden;
      sol.hidden = open;
      solBtn.textContent = open ? 'أظهر الحل' : 'إخفاء الحل';
      return;
    }

    const doneBtn = ev.target.closest('[data-done]');
    if (doneBtn) {
      const key = doneBtn.getAttribute('data-done');
      if (progress[key]) {
        delete progress[key];
      } else {
        progress[key] = true;
      }
      saveProgress();
      route();
      return;
    }
  });

  window.addEventListener('hashchange', route);
  route();
})();
