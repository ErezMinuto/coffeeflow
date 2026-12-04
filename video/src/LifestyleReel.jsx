import React from 'react';
import {AbsoluteFill, Img, OffthreadVideo, Sequence, interpolate, useCurrentFrame, staticFile, Easing} from 'remotion';
import {loadFont as loadHe} from '@remotion/google-fonts/Assistant';

// AI lifestyle reel (phase A, owner approval 2026-12-04). Segments come from
// scripts/reel/lifestyle/lifestyle.py: Gemini Omni clips and real photos with a slow
// zoom, cross-faded, each with an optional Hebrew caption. The last segment carries the
// end card: a REAL studio packshot (never an AI-drawn bag) and the logo.
const {fontFamily: he} = loadHe('normal', {weights: ['400', '800'], subsets: ['hebrew', 'latin']});

export const FPS = 24;           // Omni renders at 24 fps; matching it avoids judder
const FADE = 10;                 // cross-fade frames between segments
const clamp = {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'};
const ease = Easing.bezier(0.25, 0.1, 0.25, 1);

// Instagram's own chrome covers the top and bottom of a story more than a feed reel.
const SAFE = {reel: {top: 220, bottom: 260}, story: {top: 330, bottom: 360}};

export const defaultLifestyleProps = {
  format: 'reel',
  segments: [],
  end: {title: '', sub: ''},
  bag: null,
};

const framesOf = (seg) => Math.round(seg.seconds * FPS);

export const lifestyleFrames = (p) => {
  const segs = p.segments ?? [];
  if (!segs.length) return FPS;
  return segs.reduce((n, s) => n + framesOf(s), 0) - FADE * (segs.length - 1);
};

export const calculateLifestyleMetadata = ({props}) => ({
  durationInFrames: lifestyleFrames({...defaultLifestyleProps, ...props}),
  fps: FPS,
});

const shadow = '0 2px 22px rgba(0,0,0,.55), 0 1px 4px rgba(0,0,0,.6)';

const Caption = ({caption, sub, top}) => {
  const frame = useCurrentFrame();
  const o = interpolate(frame, [6, 20], [0, 1], {...clamp, easing: ease});
  if (!caption && !sub) return null;
  return (
    <div style={{position: 'absolute', top, left: 70, right: 70, textAlign: 'center', direction: 'rtl',
      fontFamily: he, color: '#fff', textShadow: shadow, opacity: o,
      transform: `translateY(${interpolate(o, [0, 1], [16, 0])}px)`}}>
      {caption ? <div style={{fontWeight: 800, fontSize: 96, lineHeight: 1.08}}>{caption}</div> : null}
      {sub ? <div style={{fontWeight: 400, fontSize: 50, marginTop: 14}}>{sub}</div> : null}
    </div>
  );
};

const Photo = ({src, focus, frames}) => {
  const frame = useCurrentFrame();
  const scale = interpolate(frame, [0, frames], [1, 1.1], clamp);
  const [x, y] = focus ?? [0.5, 0.5];
  return (
    <Img src={staticFile(src)} style={{width: '100%', height: '100%', objectFit: 'cover',
      objectPosition: `${x * 100}% ${y * 100}%`, transform: `scale(${scale})`,
      transformOrigin: `${x * 100}% ${y * 100}%`}} />
  );
};

const endStart = (frames) => Math.round(frames * 0.3);

// The last segment keeps its own caption until the end card takes over, so a shot that
// lands last (e.g. because QA dropped the one after it) does not lose its caption.
const FadeOutAt = ({at, children}) => {
  const frame = useCurrentFrame();
  return <AbsoluteFill style={{opacity: interpolate(frame, [at - 12, at], [1, 0], clamp)}}>{children}</AbsoluteFill>;
};

const EndCard = ({end, bag, frames, safe}) => {
  const frame = useCurrentFrame();
  const start = endStart(frames);
  const o = interpolate(frame, [start, start + 18], [0, 1], {...clamp, easing: ease});
  return (
    <AbsoluteFill style={{opacity: o}}>
      <Caption caption={end?.title} sub={end?.sub} top={safe.top} />
      {bag ? <Img src={staticFile(bag)} style={{position: 'absolute', right: -50, bottom: safe.bottom - 60,
        width: 760, filter: 'drop-shadow(0 26px 40px rgba(0,0,0,.45))',
        transform: `translateY(${interpolate(o, [0, 1], [40, 0])}px)`}} /> : null}
      <Img src={staticFile('logo.png')} style={{position: 'absolute', left: 80, bottom: safe.bottom,
        width: 210, filter: 'drop-shadow(0 2px 12px rgba(0,0,0,.5))'}} />
    </AbsoluteFill>
  );
};

const Segment = ({seg, frames, first, last}) => {
  const frame = useCurrentFrame();
  const fadeIn = first ? 1 : interpolate(frame, [0, FADE], [0, 1], clamp);
  const fadeOut = last ? 1 : interpolate(frame, [frames - FADE, frames], [1, 0], clamp);
  return (
    <AbsoluteFill style={{opacity: Math.min(fadeIn, fadeOut), backgroundColor: '#000'}}>
      {seg.kind === 'video'
        ? <OffthreadVideo src={staticFile(seg.src)} style={{width: '100%', height: '100%', objectFit: 'cover'}}
            volume={(f) => interpolate(f, [0, FADE, frames - FADE, frames], [first ? 1 : 0, 1, 1, last ? 1 : 0], clamp)} />
        : <Photo src={seg.src} focus={seg.focus} frames={frames} />}
    </AbsoluteFill>
  );
};

export const LifestyleReel = (props) => {
  const p = {...defaultLifestyleProps, ...props};
  const safe = SAFE[p.format === 'story' ? 'story' : 'reel'];
  const segs = p.segments ?? [];
  let from = 0;
  return (
    <AbsoluteFill style={{backgroundColor: '#000'}}>
      {segs.map((seg, i) => {
        const frames = framesOf(seg);
        const at = from;
        from += frames - FADE;
        const last = i === segs.length - 1;
        return (
          <Sequence key={i} from={at} durationInFrames={frames}>
            <Segment seg={seg} frames={frames} first={i === 0} last={last} />
            {last ? (
              <>
                <FadeOutAt at={endStart(frames)}><Caption caption={seg.caption} sub={seg.sub} top={safe.top} /></FadeOutAt>
                <EndCard end={p.end} bag={p.bag} frames={frames} safe={safe} />
              </>
            ) : <Caption caption={seg.caption} sub={seg.sub} top={safe.top} />}
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
