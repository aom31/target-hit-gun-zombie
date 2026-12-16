/*
 * Target Range: UI language (Thai / English).
 *
 * The Thai text in app.js is the key: t('ข้อความ {n}', { n: 3 }) returns the
 * English entry when English is selected, otherwise the Thai text itself.
 * Anything missing from EN falls back to Thai, so an untranslated string is
 * never blank. The admin pages are staff-only and stay Thai.
 *
 * Messages from the hub arrive as Thai text; tHub() translates them by
 * replacing each number with {n} and looking that pattern up here, so the
 * firmware does not need to change.
 *
 * To add a language: add a dictionary like EN, list it in LANGS, and extend pick().
 */
(() => {
  'use strict';

  const EN = {
    // ---------------------------------------------------------------- shared words
    'หัว': 'Head',
    'อก': 'Chest',
    'ท้อง': 'Belly',
    'ขา': 'Legs',
    'ปืนยาว': 'Rifle',
    'ปืนสั้น': 'Pistol',
    'ปืนไฟฟ้า': 'Electric (AEG)',
    'บาท': 'THB',
    // IPSC test speed (sport mode, ranked by time)
    'โหมด IPSC · โหมดกีฬา': 'IPSC mode · sport',
    'ไฟติดทุกจุดพร้อมกัน ยิงโดน 2 นัดไฟดับ · จับเวลาทุกนัด · ใครเร็วสุดขึ้นอันดับ': 'Every target lights at once, 2 hits put it out · every shot timed · fastest time ranks',
    'ยิ่งเร็วยิ่งขึ้นอันดับ (เทียบกับรอบที่มีจำนวนเป้าเท่ากัน)': 'The faster you are, the higher you rank (against runs with the same number of targets)',
    'IPSC 1 รอบ': 'IPSC, 1 run',
    // Restarting an interrupted game for free
    'เริ่มเล่นใหม่ (ไม่คิดเงิน)': 'Start over (no charge)',
    'เริ่มเล่นใหม่': 'Start over',
    'PIN พนักงาน': 'Staff PIN',
    'เริ่มเกมนี้ใหม่ตั้งแต่ต้น? เกมเดิมจะบันทึกว่าหยุด เกมใหม่ไม่คิดเงินเพิ่ม': 'Start this game over? The current game is saved as stopped and the new one is not charged.',
    'พักเกมเอง ต้องให้พนักงานใส่ PIN เพื่อเริ่มเล่นใหม่ฟรี': 'This game was paused by hand: a staff PIN is needed to start over for free',
    'พักเกมเอง: ต้องให้พนักงานใส่ PIN เพื่อเริ่มใหม่ฟรี': 'Paused by hand: a staff PIN is needed to start over for free',
    'หุ่นสัญญาณหลุด เริ่มเกมนี้ใหม่ได้ฟรี เกมเดิมจะบันทึกว่าหยุด': 'A target lost its connection: you can start this game over for free. The current game is saved as stopped.',
    'โหมดดวลต้องรอหุ่นกลับมาออนไลน์ครบ 2 ตัว': 'A duel needs both targets back online',
    'รอหุ่นกลับมาออนไลน์อย่างน้อย 1 ตัว': 'Waiting for at least one target to come back online',
    'หยุดเพราะขัดข้อง · เริ่มเล่นใหม่แล้ว': 'Stopped by a fault · played again',
    'หยุดเพราะขัดข้อง · เล่นใหม่ที่เกม #{id}': 'Stopped by a fault · replayed as game #{id}',
    'เล่นใหม่ไม่คิดเงิน · อ้างอิงเกม #{id}': 'Free replay · paid in game #{id}',
    'สถิติ {time} โดย {name}': 'Record {time} by {name}',
    'ท้าชิง {name}': 'Challenging {name}',
    'ต้องเร็วกว่า {time}': 'Beat {time}',
    'ทำเวลาให้เร็วกว่า {time}': 'Finish faster than {time}',
    'ไม่นับอันดับ (หยุดก่อนครบ)': 'Not ranked (stopped early)',
    'เกมทดสอบ · ไม่บันทึก ไม่ลงอันดับ': 'Test run · not saved or ranked',
    'ทำลายสถิติตัวเอง เร็วขึ้น {n}': 'Personal best, {n} faster',
    'ชนะสถิติของ {name} แล้ว! (เร็วกว่า {n})': "You beat {name}'s record! ({n} faster)",
    'ช้ากว่า {name} อยู่ {n}': '{n} slower than {name}',
    'เวลารวม (วินาที)': 'Total time (seconds)',
    'นัดแรก': 'First shot',
    'เล่นฟรี': 'Free play',
    '{score} แต้ม': '{score} pts',
    '🏆 สถิติโหมดนี้: <b>{score}</b> โดย {name}': '🏆 Record for this mode: <b>{score}</b> by {name}',
    'ท้าชิงอันดับ 1 · {score}': 'Beat #1 · {score}',
    'กติกา': 'Rules',
    'กด START แล้วฟังคำสั่ง Shooter → Are you ready → Stand by จากนั้นเสียงบี๊บยาว ไฟจะติดพร้อมกันทุกจุดที่เปิดใช้ และเริ่มจับเวลาทันที': 'Press START and listen for the calls Shooter, Are you ready, Stand by, then the long beep: every target in play lights at once and the clock starts right away',
    'ยิงโดน 2 นัดในเป้าเดียวกัน ไฟเป้านั้นจึงดับ': 'Hit a target twice to put its light out',
    'จบเมื่อเป้าสุดท้ายดับ แล้วสรุปเวลารวม และเวลาห่างของแต่ละนัด แต่ละเป้า': 'The run ends when the last target goes out, then shows the total time and the split of every shot and target',
    '{n} เป้า · {shots} นัด · หุ่น {ids}': '{n} targets · {shots} shots · targets {ids}',
    'เคลียร์ {a}/{b} เป้า': 'Cleared {a}/{b}',
    '{n} นัด': '{n} shots',
    'ห่างนัดล่าสุด {s}': 'Last split {s}',
    'เหลือ {n} เป้า': '{n} left',
    'นัด 1 {w}': 'Shot 1 {w}',
    'นัด 2 {w} · ไฟดับ': 'Shot 2 {w} · cleared',
    'เวลารวม (จากสัญญาณถึงนัดสุดท้าย)': 'Total time (beep to last shot)',
    'วิ': 's',
    'เคลียร์ครบ {n} เป้า': 'All {n} targets cleared',
    'หยุดก่อนครบ · เคลียร์ {a}/{b} เป้า': 'Stopped early · cleared {a}/{b}',
    'นัดแรก (จากสัญญาณ)': 'First shot (from beep)',
    'ห่างเฉลี่ยต่อนัด': 'Average split',
    'ดับเบิลแทปเร็วสุด': 'Fastest double tap',
    'ดับเบิลแทปเฉลี่ย': 'Average double tap',
    'ย้ายเป้าเฉลี่ย': 'Average transition',
    'เป้าที่เคลียร์': 'Targets cleared',
    'แต่ละเป้า': 'Per target',
    'ดับเบิลแทป = ห่างระหว่างนัด 1 กับนัด 2 ในเป้าเดียวกัน · ย้ายเป้า = จากนัดที่ดับเป้าก่อนหน้าถึงนัดแรกของเป้านี้':
      'Double tap = time between shot 1 and shot 2 on the same target · Transition = from the shot that cleared the previous target to the first shot on this one',
    'เป้า': 'Target',
    'นัด 1': 'Shot 1',
    'นัด 2': 'Shot 2',
    'ดับเบิลแทป': 'Double tap',
    'ย้ายเป้า': 'Transition',
    'แต่ละนัด': 'Per shot',
    'นัด': 'Shot',
    'เวลา': 'Time',
    'ห่างจากนัดก่อน': 'Split',
    'จากสัญญาณ': 'from beep',
    'นัด {r}': 'shot {r}',
    'ยิงอีกครั้ง': 'Run again',
    'เลือกปืน': 'Choose a gun',
    'ไปหน้าชำระเงิน': 'Go to payment',
    'เลือกเกม': 'Choose',
    'เริ่มเล่น': 'Play',
    'ทดลองเล่น': 'Trial',
    'ทั้งหมด': 'All',
    'ค้นหาชื่อผู้เล่น': 'Search player name',
    'ตั้งแต่วันที่': 'From',
    'ถึงวันที่': 'To',
    'แสดงเพิ่ม': 'Show more',
    'ไม่พบเกมตามที่เลือก': 'No games match',
    'โดน {h} · หลุด {m} · ผิด {w} · แม่น {a}%': 'hit {h} · missed {m} · wrong {w} · {a}% accurate',
    'ปืน {g}': 'gun {g}',
    'ชำระ {p}': 'paid {p}',
    'ปิด WiFi สนามแล้วสแกนด้วยเน็ตมือถือ จะได้รูปสรุปผลไว้เก็บหรือแชร์ · หรือกด "เปิดการ์ดในเครื่องนี้"':
      'Turn off the range Wi-Fi and scan with mobile data to get your result card to keep or share · or tap "Open the card here".',
    'ลิงก์การ์ดไม่ถูกต้อง': 'This card link is broken',
    '① สแกนต่อ WiFi': '① Scan to join the Wi-Fi',
    '② สแกนเปิดเกม': '② Scan to open the game',
    'อันดับวันนี้': 'Today\'s top 5',
    'ยังไม่มีเกมวันนี้ เป็นคนแรกเลย!': 'No games yet today. Be the first!',
    'เล่นจบแล้ว QR การ์ดผลคะแนนจะขึ้นที่จอนี้ สแกนด้วยมือถือที่มีอินเทอร์เน็ต (ปิด WiFi สนามก่อนสแกน)':
      'After each game your result card QR shows here. Scan it with a phone that has internet (turn the range Wi-Fi off first).',
    'ออกจากโหมดจอ': 'Leave screen mode',
    'ผู้เล่น': 'Player',
    'ชื่อผู้เล่น (บังคับ ขึ้นในตารางอันดับ)': 'Player name (required, shown on the ranking)',
    'สมาชิก · บันทึกประวัติให้': 'member · history saved',
    'เปลี่ยน': 'Change',
    'เข้าสู่ระบบสมาชิก': 'Member sign in',
    'สมัครสมาชิก': 'Join as member',
    'ไม่เข้าสู่ระบบก็เล่นได้ แต่เกมจะไม่รวมในประวัติสมาชิก': 'You can play without signing in, but the game won\'t join a member history',
    'ชื่อสมาชิก': 'Member name',
    'หลัก': 'digits',
    'เข้าสู่ระบบ': 'Sign in',
    'ชื่อสมาชิก (ขึ้นในตารางอันดับ)': 'Member name (shown on the ranking)',
    'ตั้ง PIN 4 หลัก': 'Choose a 4-digit PIN',
    'ใส่ PIN อีกครั้ง': 'PIN again',
    '4 หลักท้ายเบอร์มือถือ (ไม่บังคับ ใช้ตอนลืม PIN)': 'Last 4 digits of your phone (optional, for a forgotten PIN)',
    'ยินยอมให้ร้านเก็บชื่อ, PIN (แบบเข้ารหัส) และ 4 หลักท้ายเบอร์ (ถ้ากรอก) เพื่อบันทึกประวัติการเล่นของฉัน ลบบัญชีได้ทุกเมื่อที่หน้าประวัติของฉัน':
      'I agree the range keeps my name, PIN (hashed) and the last 4 phone digits (if given) to record my games. I can delete my account any time on My history.',
    'กรอกชื่อสมาชิก': 'Enter the member name',
    'PIN ต้องเป็นตัวเลข 4 หลัก': 'The PIN must be 4 digits',
    'PIN ทั้งสองช่องไม่ตรงกัน': 'The two PINs differ',
    'เบอร์ต้องเป็นตัวเลข 4 หลักท้าย หรือเว้นว่าง': 'Phone: last 4 digits, or leave it empty',
    'สวัสดี {name} · เกมนี้จะบันทึกในประวัติของคุณ': 'Hi {name} · this game goes into your history',
    'กรอกชื่อผู้เล่นก่อนเริ่มเกม': 'Enter the player name first',
    'ประวัติของ {name}': '{name}\'s history',
    'ประวัติของฉัน': 'My history',
    'เปิดลิงก์ "ดูจากบ้าน" จากหน้าประวัติของฉันที่สนาม แล้วหน้านี้จะจำไว้ให้': 'Open the "view from home" link from My history at the range; this page then remembers it',
    'ยังไม่ได้เข้าสู่ระบบสมาชิกในเครื่องนี้': 'No member signed in on this phone',
    'กด "เข้าสู่ระบบสมาชิก" หรือ "สมัครสมาชิก" ที่หน้าเลือกโหมด แล้วประวัติจะอยู่ที่นี่': 'Sign in or join on the game setup screen; your history then shows here',
    'ไปเลือกโหมด': 'Choose a mode',
    'โหลดประวัติไม่สำเร็จ ตรวจการเชื่อมต่อแล้วลองใหม่': 'Could not load the history. Check the connection and try again.',
    'หน้านี้จำลิงก์ของคุณไว้แล้ว เก็บลิงก์ไว้เป็นความลับ ใครได้ลิงก์ก็ดูประวัตินี้ได้': 'This page remembers your link. Keep it private: anyone with it can see this history.',
    'ดูประวัติจากบ้าน': 'View from home',
    'คัดลอกลิงก์': 'Copy link',
    'สแกนหรือเก็บลิงก์นี้ไว้ เปิดจากเน็ตมือถือที่ไหนก็ได้ ใครได้ลิงก์ก็ดูประวัตินี้ได้ เก็บไว้เป็นความลับ': 'Scan or save this link and open it anywhere on mobile data. Anyone with it can see this history: keep it private.',
    'ดูจากบ้านได้เมื่อร้านเปิดระบบดูออนไลน์': 'Viewing from home works once the range turns on the online view',
    'ออกจากระบบในเครื่องนี้': 'Sign out on this phone',
    'ลบบัญชีของฉัน': 'Delete my account',
    'เกม': 'games',
    'วันที่มาเล่น': 'days played',
    'ปืนที่ใช้บ่อย': 'favourite gun',
    'ยังไม่มีเกม เล่นเกมแรกแล้วจะขึ้นที่นี่': 'No games yet. Your first game will show here.',
    'คัดลอกลิงก์แล้ว': 'Link copied',
    'คัดลอกลิงก์นี้': 'Copy this link',
    'ลบบัญชี {name}?': 'Delete {name}?',
    'ประวัติจะไม่ผูกกับบัญชีอีก และลิงก์ดูจากบ้านจะใช้ไม่ได้': 'Games stay but leave the account, and the home link stops working.',
    'ลบบัญชี': 'Delete account',
    'ตกลง': 'OK',
    'ยกเลิก': 'Cancel',
    'ปิด': 'Close',
    'บัญชีสมาชิกในเครื่องนี้หมดอายุ เข้าสู่ระบบใหม่': 'This phone\'s member sign-in expired: sign in again',
    'ผู้เล่นทั้งสองเป็นสมาชิกคนเดียวกันไม่ได้': 'Both players can\'t be the same member',
    'ติ๊กยินยอมให้เก็บข้อมูลก่อนสมัครสมาชิก': 'Tick the consent box to join',
    'ชื่อนี้มีสมาชิกใช้แล้ว ใช้ชื่ออื่น หรือเข้าสู่ระบบ': 'That name is taken: choose another or sign in',
    'สมาชิกเต็มแล้ว ติดต่อพนักงาน': 'Membership is full: ask the staff',
    'กรอกชื่อ (ไม่เกิน 16 ตัวอักษร)': 'Enter a name (up to 16 characters)',
    'ใส่ PIN ผิดหลายครั้ง รอ 5 นาทีแล้วลองใหม่ หรือให้พนักงานรีเซ็ต PIN': 'Too many wrong PINs: wait 5 minutes, or ask staff to reset it',
    'ชื่อหรือ PIN ไม่ถูกต้อง': 'Wrong name or PIN',
    'ลบบัญชีสมาชิกแล้ว': 'Account deleted',
    'จ่ายเงินที่หน้าถัดไป เมื่อพนักงานยืนยันรับเงิน ปุ่ม START จะขึ้นให้กด': 'Pay on the next screen. Once staff confirm the payment, the START button appears.',
    'ชำระเงิน': 'Payment',
    'กลับหน้าแรก': 'Home',
    'กลับไปหน้าชำระเงิน': 'Back to payment',
    'รายการนี้ถูกยกเลิกหรือหมดเวลาแล้ว': 'This order was cancelled or has expired',
    'ยังไม่มีรายการที่ต้องชำระ': 'Nothing to pay',
    'เลือกโหมดใหม่': 'Choose a mode',
    'ได้รับเงินแล้ว': 'Paid',
    'รอชำระเงิน': 'Awaiting payment',
    'สแกนจ่ายด้วยแอปธนาคาร (พร้อมเพย์)': 'Scan with your banking app (PromptPay)',
    'ชำระเงินที่พนักงาน': 'Pay the staff',
    'พร้อมเพย์': 'PromptPay',
    'QR ของร้าน': 'Shop QR',
    'โอน / สแกน QR': 'Transfer / scan QR',
    'เงินสด': 'Cash',
    'วิธีชำระเงิน': 'Payment method',
    'รูปสำหรับชำระเงิน': 'Payment QR / account',
    'สแกนหรือโอนตามรูป ยอด {amount}': 'Scan or transfer as shown: {amount}',
    'จ่ายเงินสด {amount} ที่พนักงาน': 'Pay {amount} in cash to the staff',
    'จ่ายเงินสดกับพนักงาน เมื่อพนักงานยืนยันรับเงิน ปุ่ม START จะขึ้นที่หน้านี้': 'Pay the staff in cash. START appears here once they confirm.',
    'ได้รับเงินโอนแล้ว': 'Transfer received',
    'ได้รับเงินสดแล้ว': 'Cash received',
    'เล่นฟรี ไม่คิดเงิน (เจ้าของ)': 'Free play, no charge (owner)',
    'เริ่มเกมได้ทันที ไม่ผ่านหน้าชำระเงิน บันทึกในประวัติว่าเล่นฟรี': 'Starts right away without payment; saved as free play',
    'ปิดอยู่: คิดเงินตามปกติ': 'Off: normal pricing',
    'ฟรี': 'FREE',
    'เล่นฟรี': 'Free play',
    'ออกจากระบบแล้ว': 'Signed out',
    'จ่ายแล้วแจ้งพนักงาน เมื่อพนักงานยืนยันรับเงิน ปุ่ม START จะขึ้นที่หน้านี้': 'After paying, tell the staff. START appears here once they confirm.',
    'สำหรับพนักงาน: ยืนยันรับเงินที่เครื่องนี้': 'Staff: confirm payment on this phone',
    'ยืนยันได้รับเงิน': 'Confirm payment received',
    'ยกเลิกรายการ': 'Cancel order',
    'ยกเลิกรายการนี้?': 'Cancel this order?',
    'ได้รับเงินแล้ว พร้อมแล้วกด START': 'Payment received. Press START when ready.',
    'มีเกมกำลังเล่นอยู่ รอเกมจบแล้วกด START': 'A game is on. Press START when it ends.',
    'ยังไม่ได้เชื่อมต่อ hub': 'Not connected to the hub',
    'ไม่พบรายการนี้ (ถูกยกเลิกหรือหมดเวลา)': 'Order not found (cancelled or expired)',
    'เริ่มเกมได้จากเครื่องที่สั่งรายการนี้เท่านั้น': 'Only the phone that placed this order can start it',
    'รอพนักงานยืนยันการรับเงินก่อน': 'Waiting for staff to confirm payment',
    'ชำระเงินที่หน้าชำระเงินก่อน หรือให้พนักงานเริ่มเกม': 'Pay on the payment page first, or ask staff to start',
    'ยืนยันรับเงินแล้ว ผู้เล่นกด START ได้เลย': 'Payment confirmed: the player can press START',
    'ยกเลิกรายการแล้ว': 'Order cancelled',
    'รายการนี้จ่ายเงินแล้ว ให้พนักงานยกเลิก': 'This order is paid: ask staff to cancel it',
    'PIN พนักงานไม่ถูกต้อง': 'Wrong staff PIN',
    'ทดลองเล่น {s} วิ': 'Trial {s}s',
    'สรุปราคา': 'Price',
    'รวม': 'Total',
    'ยังไม่ได้เลือกปืน': 'no gun chosen',
    'เข้าระบบผู้ดูแลอยู่: กดปุ่มด้านล่างเมื่อรับเงินแล้ว': 'Signed in as staff: press the button once paid',
    'PIN พนักงาน (ยืนยันว่ารับเงินแล้ว)': 'Staff PIN (confirms payment)',
    'รับเงินแล้ว · เริ่มเกม': 'Paid · start game',
    'เลือกปืนก่อนเริ่มเกม': 'Choose a gun first',
    'ใส่ PIN พนักงานเพื่อยืนยันว่ารับเงินแล้ว': 'Staff PIN needed to confirm payment',
    'PIN พนักงานไม่ถูกต้อง: ใส่ PIN เพื่อยืนยันว่ารับเงินแล้ว': 'Wrong staff PIN: enter it to confirm payment',
    'เวลาเล่นนี้ไม่มีในรายการราคา': 'That play time is not on the price list',
    'ไม่พบปืนที่เลือก รีเฟรชหน้าเว็บแล้วลองใหม่': 'That gun is gone: reload the page and try again',
    'ไหล่': 'Shoulder',
    'แขน': 'Arm',
    'ง่าย': 'Easy',
    'ปานกลาง': 'Normal',
    'ยาก': 'Hard',
    '{s} วิ': '{s}s',
    'เล่น 2 คน': '2 players',
    'เล่นคนเดียว': 'Solo',
    'ดวล 2 คน': 'Versus',
    'กำลังโหลด…': 'Loading…',
    'กลับ': 'Back',
    'หน้าแรก': 'Home',
    'อันดับ': 'Ranking',
    'ประวัติ': 'History',
    'แต้ม': 'pts',
    'คะแนน': 'Score',
    'หุ่น {n}': 'Target {n}',
    'ผู้เล่น {n}': 'Player {n}',
    'เล่นเลย': 'Play now',

    // ---------------------------------------------------------------- index.html
    'เล่น': 'Play',
    'ท้าทาย': 'Challenge',
    'เมนูหลัก': 'Main menu',
    'กำลังเชื่อมต่อ…': 'Connecting…',
    'เตรียมพร้อม': 'Get ready',

    // ---------------------------------------------------------------- top bar and banners
    'โหมดทดลอง': 'Demo',
    'ออนไลน์': 'Online',
    'ขาดการเชื่อมต่อ': 'Offline',
    'ไม่ออนไลน์': 'not online',
    'จำลอง (โหมดทดสอบ)': 'simulated (test mode)',
    'หุ่น {n}: {s}': 'Target {n}: {s}',
    'กำลังเชื่อมต่อ hub… ตรวจว่ามือถือต่อ WiFi ของสนามอยู่': 'Connecting to the hub… check that your phone is on the range Wi-Fi',
    'กำลังจูนเซนเซอร์ ยังเริ่มเกมไม่ได้': 'Sensors are being tuned. Games can start when tuning ends.',
    'โหมดทดสอบ: หุ่น {ids} เป็นหุ่นจำลอง แตะโซนบนรูปหุ่นเพื่อยิง': 'Test mode: target {ids} is simulated. Tap a zone on the picture to shoot.',
    'ยังไม่ได้เชื่อมต่อ hub': 'Not connected to the hub',
    'PIN ไม่ถูกต้อง': 'Wrong PIN',

    // ---------------------------------------------------------------- live feed
    'ผิดจุด ({z})': 'Wrong zone ({z})',
    '{p} ผิดจุด ({z})': '{p} wrong zone ({z})',
    'หลุดเป้า ({z})': 'Missed ({z})',

    // ---------------------------------------------------------------- home
    'ไฟขึ้นตรงไหน ยิงตรงนั้น · ยิ่งไว ยิ่งแม่น ยิ่งขึ้นอันดับ': 'Shoot where the light is · Faster and sharper means a higher rank',
    'กลับไปที่เกม': 'Back to the game',
    'ยิงหุ่นทั้ง 2 ตัว เป้าขึ้นพร้อมกันได้ 2 จุด': 'Shoot both targets. Up to 2 zones light at once.',
    'คนละหุ่น เป้าขึ้นพร้อมกัน จุดเดียวกัน ใครแต้มสูงกว่าชนะ': 'One mannequin each, same target at the same moment. Higher score wins.',
    'ผู้ดูแลระบบ': 'Staff',
    'ยังไม่มีสถิติ': 'No records yet',
    'เล่นเกมแรกแล้วชื่อคุณจะขึ้นเป็นอันดับ 1': 'Play the first game and your name goes straight to #1',
    'ท้าชิงอันดับ 1': 'Beat #1',
    'ดูอันดับทั้งหมด': 'Full ranking',
    'กำลังจูนเซนเซอร์อยู่': 'Sensors are being tuned',
    'รอหุ่น {ids} เชื่อมต่อ…': 'Waiting for target {ids}…',
    'มีเกมกำลังเล่นอยู่': 'A game is already running',
    'หุ่นทั้ง 2 ตัวพร้อมแล้ว': 'Both targets are ready',
    'เล่นคนเดียวได้ด้วยหุ่น {ids} (หุ่น {off} ไม่ออนไลน์)': 'Solo ready on target {ids} (target {off} is offline)',

    // ---------------------------------------------------------------- setup
    'ผู้เล่น {n} · หุ่น {n}': 'Player {n} · Target {n}',
    'ชื่อผู้เล่น (ขึ้นในตารางอันดับ)': 'Your name (shown on the ranking)',
    'เวลาเกม': 'Game time',
    'ความยาก': 'Difficulty',
    '{n} เป้า · ไฟ {s} วิ': '{n} targets · light {s}s',
    '{n} เป้า': '{n} targets',
    'เป้า {a}/{b}': 'Target {a}/{b}',
    'ยังไม่มีใครเล่นโหมดนี้ เล่นก่อนได้อันดับ 1 ทันที': 'Nobody has played this mode yet. Play now and take #1.',
    'ทำให้ได้มากกว่า {score} แต้ม': 'Score more than {score} pts',
    'สถิติของ {name}': "{name}'s record",
    'ยกเลิกการท้าทาย': 'Cancel challenge',

    // ---------------------------------------------------------------- play
    'เกมหยุดชั่วคราว': 'Game paused',
    'เล่นต่อ': 'Resume',
    'กดค้างเพื่อพักเกม': 'Hold to pause the game',
    'กำลังอัปเดตระบบ ยังเริ่มเกมไม่ได้ ห้ามปิดเครื่อง': 'Updating the system. Games can\'t start yet. Do not power off.',
    'กำลังอัปเดตระบบ': 'Updating the system',
    'กดค้างเพื่อจบเกม': 'Hold to end the game',
    'ปิดเสียง': 'Sound off',
    'เปิดเสียง': 'Sound on',
    'เกมแรกของโหมดนี้': 'First game in this mode',
    'ทำลายสถิติ!': 'New record!',
    'เสมออันดับ 1': 'Tied for #1',
    'อีก {n} แต้ม แซง {name}': '{n} pts to pass {name}',
    'โดน {n}': 'Hit {n}',
    'หลุด {n}': 'Miss {n}',
    'ผิด {n}': 'Wrong {n}',
    'ทำลายสถิติแล้ว! 🔥': 'Record broken! 🔥',
    'ท้าชิง {name} · {score} แต้ม': 'Beat {name} · {score} pts',
    'อีก {n}': '{n} to go',
    'กดเล่นต่อเมื่อพร้อม': 'Press Resume when ready',
    'รอหุ่นกลับมาออนไลน์…': 'Waiting for the target to come back online…',

    // ---------------------------------------------------------------- result
    'เสมอ!': 'Draw!',
    'ชนะสถิติของ {name} แล้ว! (+{n})': "You beat {name}'s record! (+{n})",
    'ขาดอีก {n} แต้ม จะชนะ {name}': '{n} pts short of beating {name}',
    'ไม่นับอันดับ (หยุดก่อนหมดเวลา)': 'Not ranked (stopped early)',
    'สถิติใหม่ อันดับ 1!': 'New record, #1!',
    'ทำลายสถิติตัวเอง +{n}': 'Personal best +{n}',
    'สถิติตัวเอง {n}': 'Personal best {n}',
    'จาก {n}': 'of {n}',
    'ยิงโดน': 'Hits',
    'หลุดเป้า': 'Misses',
    'ผิดจุด': 'Wrong',
    'ความแม่น': 'Accuracy',
    'เวลาเฉลี่ย': 'Avg time',
    'คอมโบสูงสุด': 'Best combo',
    'เร็วที่สุด': 'Fastest',
    'เล่นซ้ำ': 'Play again',
    'ดูอันดับ': 'Ranking',
    'ประวัติทั้งหมด': 'All history',
    'สรุปผล': 'Results',
    'เกม #{id}': 'Game #{id}',
    'สแกนรับการ์ดผลการเล่น': 'Scan to get your result card',
    'ใช้มือถือที่ต่อ WiFi สนามสแกน QR นี้ จะได้รูปสรุปผลเกมนี้ไว้เก็บหรือแชร์': 'Scan this QR with a phone on the range Wi-Fi to get a picture of this game to save or share.',
    'เปิดการ์ดในเครื่องนี้': 'Open the card here',
    'ยังไม่มีผลการเล่น': 'No results yet',
    'ไม่พบเกมนี้': 'Game not found',

    // ---------------------------------------------------------------- ranking, challenge, history
    'ยังไม่มีใครเล่นโหมดนี้': 'Nobody has played this mode yet',
    // Ranking periods and season points
    'วันนี้': 'Today',
    'สัปดาห์นี้': 'This week',
    'เดือนนี้': 'This month',
    'ตลอดกาล': 'All time',
    'แต้มสะสม': 'Season points',
    '{period} ยังไม่มีใครเล่นโหมดนี้': '{period}: nobody has played this mode yet',
    'ดูอันดับตลอดกาล': 'See all-time ranking',
    'สถิติตลอดกาล {score} โดย {name}': 'All-time record {score} by {name}',
    '{period} · แสดงผลดีที่สุดของแต่ละคน': '{period} · each player\'s best result',
    '{period} ยังไม่มีใครเก็บแต้ม': '{period}: nobody has scored points yet',
    'เล่นเพื่อเก็บแต้ม': 'Play to earn points',
    'แต้มสะสมคิดยังไง': 'How season points work',
    // After a game: next goal, levels, badges
    '{n} แต้ม': '{n} pts',
    'เป้าหมายต่อไป': 'Next goal',
    'อีก {gap} จะแซง {name} ขึ้นอันดับ {rank} สัปดาห์นี้': '{gap} more to pass {name} for #{rank} this week',
    'เร็วขึ้นอีก {gap} จะแซง {name} ขึ้นอันดับ {rank} สัปดาห์นี้': '{gap} faster to pass {name} for #{rank} this week',
    'อันดับ 1 สัปดาห์นี้! อีก {gap} จะทำลายสถิติตลอดกาลของ {name}': '#1 this week! {gap} more to break {name}\'s all-time record',
    'อันดับ 1 สัปดาห์นี้! เร็วขึ้นอีก {gap} จะทำลายสถิติตลอดกาลของ {name}': '#1 this week! {gap} faster to break {name}\'s all-time record',
    'คุณคือเจ้าของสถิติตลอดกาล 👑 รักษาไว้ให้ได้': 'You hold the all-time record 👑 Defend it!',
    'ท้าชิงกับ {name}': 'Challenge {name}',
    'อันดับ 1 สัปดาห์นี้': '#1 this week',
    'นำอันดับ 1 สัปดาห์นี้!': 'Leading this week!',
    'อีก {n} แต้มถึง {level}': '{n} points to {level}',
    'ระดับสูงสุดแล้ว': 'Top level reached',
    'ปลดล็อกเหรียญใหม่!': 'New badge unlocked!',
    'เหรียญ {n}/{total}': 'Badges {n}/{total}',
    'เกมแรก': 'First game',
    'เล่นจบเกมแรก': 'Finish your first game',
    'ขาประจำ': 'Regular',
    'มาเล่น 5 วัน': 'Play on 5 different days',
    'มือเก๋า': 'Veteran',
    'เล่นจบ 20 เกม': 'Finish 20 games',
    'ตาเหยี่ยว': 'Hawk eye',
    'แม่น 95% ขึ้นไป ยิงโดน 15 ครั้งขึ้นไปในเกมเดียว': '95%+ accuracy with 15+ hits in one game',
    'เกรด S': 'Grade S',
    'ได้เกรด S': 'Get grade S',
    'เฮดช็อต': 'Headshot',
    'ยิงโดนหัว 10 ครั้งในเกมเดียว': '10 head hits in one game',
    'นักดวล': 'Duelist',
    'ชนะดวล 5 ครั้ง': 'Win 5 duels',
    'สายโหด': 'Hardcore',
    'ได้เกรด A ขึ้นไปในระดับยาก': 'Grade A or better on hard',
    'ครบทุกโหมด': 'All modes',
    'เล่นจบครบ เล่นคนเดียว ดวล และ IPSC': 'Finish a solo, a duel and an IPSC game',
    'เจ้าของสถิติ': 'Record holder',
    'เคยทำสถิติอันดับ 1 ของโหมด': 'Set a #1 record in a mode',
    // Dare a friend, someone passed you, big-screen slides
    'เจ้าแห่งวันนี้: {name}': 'King of the day: {name}',
    'เกมที่เพิ่งจบ': 'Just played',
    '{name} ท้าคุณ! ทำได้ {score} ใน {mode} ที่ ZOMBIE BLASTER กล้ารับคำท้าไหม?': '{name} dares you! Scored {score} in {mode} at ZOMBIE BLASTER. Can you beat it?',
    'ส่งคำท้าให้เพื่อน': 'Dare a friend',
    'ส่งทาง LINE': 'Send on LINE',
    'ลิงก์คำท้าไม่ถูกต้อง': 'This dare link is not valid',
    'คุณถูกท้า!': 'You\'ve been dared!',
    '{name} ท้าคุณ!': '{name} dares you!',
    'รับคำท้า': 'Take the dare',
    'ระบบจะตั้งโหมด ความยาก และเวลาให้เหมือนรอบนั้น ระหว่างเล่นมีแถบบอกว่ายังขาดอีกเท่าไร': 'The mode, level and play time are set to match. While you play, a bar shows how far you are.',
    'รับคำท้าที่สนาม': 'Take the dare at the range',
    'เปิดหน้านี้ค้างไว้ แล้วมาที่สนาม': 'Keep this page open and come to the range',
    'ต่อ WiFi ของสนาม แล้วกดปุ่มด้านล่าง (WiFi สนามอาจไม่มีอินเทอร์เน็ต จึงต้องเปิดหน้านี้ไว้ก่อน)': 'Join the range Wi-Fi, then tap the button below (the range Wi-Fi may have no internet, so open this page first)',
    'รับคำท้า (ต่อ WiFi สนามแล้ว)': 'Take the dare (on range Wi-Fi)',
    'ดูอันดับสด': 'Live ranking',
    'มีคนแซงคุณ!': 'Someone passed you!',
    'แซง {name} ใน {mode}': 'passed {name} in {mode}',
    'จาก #{a} เป็น #{b}': 'from #{a} to #{b}',
    'เอาคืน': 'Take it back',
    'ไปที่สนามแล้วเอาอันดับคืนมา!': 'Come to the range and take your place back!',
    // Fair boards: members only, names a guest can't take over
    'เฉพาะสมาชิก': 'Members only',
    'อันดับนี้นับเฉพาะสมาชิก ชื่อที่แขกพิมพ์เองจึงแอบอ้างไม่ได้ สมัครสมาชิกฟรีที่หน้าเลือกโหมด': 'This board counts members only, so nobody can type someone else\'s name onto it. Sign up free on the game setup page.',
    'ชื่อนี้เป็นของสมาชิก ⭐ ถ้าเป็นคุณ กด "เข้าสู่ระบบสมาชิก" เกมนี้จะได้นับในอันดับและประวัติของคุณ ถ้าเล่นแบบแขก จะขึ้นเป็นคนละคน': 'A member ⭐ uses this name. If it\'s you, tap "Member sign in" so this game counts on your ranking and history. Played as a guest, it shows as someone else.',
    'เล่นจบ 1 เกม = 10 แต้ม · เกรด S +15 · A +10 · B +6 · C +3 · ชนะดวล +5 · IPSC เคลียร์ครบ = 20': 'Each finished game = 10 points · grade S +15 · A +10 · B +6 · C +3 · duel win +5 · IPSC run cleared = 20',
    'ไปเล่นเป็นคนแรก แล้วชื่อคุณจะอยู่บนสุด': 'Be the first and your name goes to the top',
    'เลือกสถิติที่อยากล้ม ระบบจะตั้งโหมด ความยาก และเวลาให้เหมือนรอบนั้น ระหว่างเล่นมีแถบบอกว่ายังขาดอีกกี่แต้ม (IPSC บอกเวลาที่ต้องทำให้ได้)': 'Pick a record to beat and the game uses the same rules. A bar shows how many points you still need (IPSC: beat the time).',
    'ยังไม่มีสถิติให้ท้าทาย': 'No records to challenge yet',
    'เล่นเกมแรกเพื่อสร้างสถิติ': 'Play the first game to set a record',
    '{n} ครั้ง': '{n} games',
    'ท้าชิงอันดับ {n} · {score}': 'Beat #{n} · {score}',
    'เกมล่าสุด': 'Recent games',
    'ผู้เล่นทั้งหมด': 'All players',
    'ประวัติการเล่น': 'Game history',
    'ดาวน์โหลด CSV': 'Download CSV',
    'หยุดก่อนหมดเวลา': 'Stopped early',
    'ยังไม่มีเกมที่เล่นจบ': 'No finished games yet',
    'ผู้เล่น': 'Players',
    '{n} เกม': '{n} games',
    'แม่น {n}%': 'accuracy {n}%',
    'ชนะ {n}': 'wins {n}',
    'เรียงตามคะแนนสูงสุดของแต่ละคน (ทุกโหมดรวมกัน) แตะชื่อเพื่อดูเกมที่ดีที่สุด': "Sorted by each player's best score (all modes). Tap a name to see their best game.",
    'ยังไม่มีผู้เล่น': 'No players yet',

    // ---------------------------------------------------------------- result card image
    'อันดับ #{rank} จาก {total}': 'Rank #{rank} of {total}',
    '🔥 สถิติใหม่ อันดับ 1!': '🔥 New record, #1!',
    '🔥 สถิติใหม่!': '🔥 New record!',
    'เฉลี่ย': 'Avg',
    'เร็วสุด': 'Fastest',
    'โดน {h} · หลุด {m} · ผิด {w}': 'Hit {h} · Miss {m} · Wrong {w}',
    'แม่น {a}% · เฉลี่ย {s}': 'Accuracy {a}% · Avg {s}',
    'ยิงให้ไว · ยิงให้แม่น · ขึ้นอันดับ 1': 'Shoot fast · Shoot straight · Be #1',
    'การ์ดผลการเล่น': 'Result card',
    'สรุปผลเกม #{id}': 'Results for game #{id}',
    'กดค้างที่รูปเพื่อบันทึกลงเครื่อง หรือใช้ปุ่มด้านล่าง': 'Press and hold the picture to save it, or use the buttons below',
    'บันทึกรูป': 'Save image',
    'แชร์': 'Share',
    'ดูรายละเอียดเกม': 'Game details',
    'มือถือต้องต่อ WiFi ของสนามจึงจะเปิดการ์ดได้': 'Your phone must be on the range Wi-Fi to open the card',

    // ---------------------------------------------------------------- join poster
    'ป้าย QR เข้าร่วมเกม': 'How-to-join QR poster',
    'ป้ายนี้มีรหัส WiFi จึงต้องเข้าระบบผู้ดูแลก่อน': 'This poster shows the Wi-Fi password, so staff must sign in first',
    'ไปหน้าผู้ดูแล': 'Staff page',
    'กำลังโหลดค่า WiFi…': 'Loading Wi-Fi settings…',
    'พิมพ์ขนาด A4 แนวตั้ง ติดที่สนามหรือหน้าเคาน์เตอร์ ถ้าเปลี่ยนชื่อหรือรหัส WiFi ต้องพิมพ์ใหม่': 'Print on A4 portrait for the range or counter. Reprint after changing the Wi-Fi name or password.',
    'พิมพ์ / บันทึก PDF': 'Print / save PDF',
    'ป้ายวิธีเข้าร่วมเกม': 'How to join',
    'สแกน 2 ขั้น แล้วยิงได้เลย': 'Two scans and you are shooting',
    'สแกนต่อ WiFi': 'Scan to join Wi-Fi',
    'รหัส': 'Password',
    'สแกนเปิดเกม': 'Scan to open the game',
    'ส่วนใหญ่หน้าเกมจะเด้งขึ้นเองหลังต่อ WiFi': 'The game page usually opens by itself after joining the Wi-Fi',
    'เลือกโหมด ใส่ชื่อ กด START': 'Pick a mode, enter your name, press START',
    'เล่นคนเดียว หรือดวล 2 คน · ยิงเฉพาะจุดที่ไฟติด · ติดอันดับบนจอทันที': 'Solo or versus · Shoot only the lit zone · Your rank shows instantly',
    'ถ้าขึ้นว่า "ไม่มีอินเทอร์เน็ต" ให้กด <b>ใช้ต่อไป / เชื่อมต่อต่อไป</b>': 'If it says "No internet", tap <b>Stay connected / Use network as is</b>',
    'ถ้าหน้าเกมไม่ขึ้น ให้สแกนขั้นที่ 2 หรือพิมพ์ {url} ใน Safari': 'If the game does not open, scan step 2 or type {url} in Safari',
    'WiFi นี้ใช้เล่นเกมเท่านั้น ไม่มีอินเทอร์เน็ต · สวมแว่นป้องกันตาทุกครั้ง': 'This Wi-Fi is for the game only and has no internet · Always wear eye protection',

    // ---------------------------------------------------------------- live view over the internet
    'ดูสด': 'Live',
    'สนามออฟไลน์': 'Range offline',
    'สนามยังไม่ออนไลน์ หน้านี้จะอัปเดตเองเมื่อ hub ต่อเน็ต': 'The range is offline. This page updates by itself when the hub is back online.',
    'หน้านี้ดูสดอย่างเดียว เริ่มหรือหยุดเกมได้ที่สนาม': 'This page is view only. Start or stop games at the range.',
    'หน้านี้ดูสดอย่างเดียว เริ่มเกมได้ที่สนาม': 'View only. Start games at the range.',
    'สแกน QR นี้ด้วยมือถือเครื่องไหนก็ได้ จะได้รูปสรุปผลเกมนี้ไว้เก็บหรือแชร์': 'Scan this QR with any phone to get a picture of this game to save or share.',

    // ---------------------------------------------------------------- messages from the hub (numbers become {n})
    'หุ่น {n} ยังไม่ออนไลน์': 'Target {n} is not online yet',
    'หุ่น {n} ขาดการเชื่อมต่อ เกมหยุดชั่วคราว': 'Target {n} lost connection. Game paused.',
    'รอให้หุ่นทั้งสองออนไลน์ก่อน': 'Wait until both targets are online',
    'รอให้หุ่นที่ใช้ในเกมนี้กลับมาออนไลน์ก่อน': 'Wait until the target in this game is back online',
    'ยังไม่มีหุ่นออนไลน์': 'No target is online yet',
    'โหมดดวลต้องใช้หุ่นทั้ง 2 ตัว': 'A duel needs both targets',
    'โหมดเกมไม่ถูกต้อง': 'Invalid game mode',
    'เวลาเกมต้องอยู่ระหว่าง {n}–{n} วินาที': 'Game time must be {n}–{n} seconds',
    'ระดับความยากไม่ถูกต้อง': 'Invalid difficulty',
    'ชื่อผู้เล่นไม่ถูกต้อง': 'Invalid player name',
    'หุ่นต้องเปิดใช้อย่างน้อย 1 โซน': 'Each target needs at least 1 zone enabled',
    'ยังไม่ได้เริ่มเกม': 'The game has not started',
    'ต้องใส่ PIN ผู้ดูแลก่อน': 'Staff PIN required',
    'บันทึกประวัติไม่สำเร็จ': 'Could not save the game history',
    'รูปแบบคำสั่งไม่ถูกต้อง': 'Invalid command',
    // ---------------------------------------------------------------- demo bar (web/demo.js)
    '<b>โหมดทดลอง</b> · แตะโซนบนหุ่นในหน้าเกมเพื่อยิง · PIN พนักงาน 1111 · ผู้จัดการ 1212 · เจ้าของ 1922': '<b>Demo</b> · Tap a zone on the target to shoot · PIN staff 1111 · manager 1212 · owner 1922',
    'บอทยิง: เปิด': 'Bot: on',
    'บอทยิง: ปิด': 'Bot: off',
    'ทำให้หุ่น 2 หลุด': 'Disconnect target 2',
    'ให้หุ่น 2 กลับมา': 'Reconnect target 2',

    'ใส่ PIN ผิดหลายครั้ง รอ {n} นาทีแล้วลองใหม่': 'Too many wrong PINs. Wait {n} minute and try again.',
    // ---------------------------------------------------------------- version lock (hub firmware and page do not match)
    'ระบบรออัปเดตให้ครบก่อน ตอนนี้ยังใช้งานไม่ได้': 'The system is waiting for an update to finish and cannot be used yet',
    'หน้าเว็บ': 'Page',
    'เฟิร์มแวร์ hub': 'hub firmware',
    'รุ่นเก่า': 'old version',
    'เฟิร์มแวร์ใหม่': 'New firmware',
    'ถูกย้อนกลับอัตโนมัติ': 'was rolled back automatically',
    'ระบบกำลังรออัปเดตให้ครบ': 'Waiting for the update to finish',
    'หน้าเว็บกับเฟิร์มแวร์ hub เป็นคนละเวอร์ชัน จึงปิดการใช้งานไว้ก่อน เพื่อไม่ให้เกมหรือการชำระเงินทำงานผิดพลาด': 'The page and the hub firmware are different versions, so the game is locked to keep games and payments from going wrong.',
    'กรุณาแจ้งเจ้าของร้าน': 'Please tell the shop owner',
    'สำหรับเจ้าของร้าน: ไปหน้าอัปเดต': 'Shop owner: go to the update page',
    'เวอร์ชันไม่ตรงกัน ลูกค้าใช้งานไม่ได้จนกว่าจะอัปเดตครบ': 'Versions do not match. Customers cannot play until the update is complete.',
    'เข้าสู่ระบบด้วย PIN เจ้าของด้านล่าง แล้วกดติดตั้งอีกครั้ง': 'Sign in with the owner PIN below, then install again',
    'กำลังติดตั้ง': 'Installing',
    'หลัง hub รีสตาร์ท ปล่อยไว้อย่างน้อย 1 นาที ห้ามถอดปลั๊กหรือกดรีสตาร์ท ถ้าติดตั้งแล้วยังขึ้นแบบนี้ ให้ติดต่อผู้ติดตั้งระบบเพื่ออัปเดตผ่านสาย USB': 'After the hub restarts, leave it for at least 1 minute: do not unplug or restart it. If this still shows after installing, contact your installer to update over USB.',
    'ติดตั้งเฟิร์มแวร์ hub อีกครั้ง': 'Reinstall hub firmware',
    'ตรวจเวอร์ชัน': 'Check version',
    'ติดตั้งเฟิร์มแวร์ hub อีกครั้ง?': 'Reinstall hub firmware?',
    'hub จะรีสตาร์ท หลังจากนั้นปล่อยไว้ 1 นาที ห้ามปิดเครื่อง': 'The hub will restart. Leave it for 1 minute afterwards and do not switch it off.',
    'ติดตั้ง': 'Install',
    // ---------------------------------------------------------------- home-screen icon and file pickers
    'เข้าใจแล้ว': 'Got it',
    'หน้านี้เปิดอยู่ในหน้าต่างลงชื่อเข้าใช้ WiFi ซึ่งเลือกรูปหรือไฟล์ไม่ได้': 'This page is open in the Wi-Fi sign-in window, which cannot pick photos or files.',
    'ให้ปิดหน้าต่างนี้ เปิด Safari หรือ Chrome แล้วพิมพ์': 'Close this window, open Safari or Chrome and type',
    'กดแล้วไม่มีหน้าต่างเลือกรูปหรือไฟล์? ให้เปิดหน้านี้ใน Safari หรือ Chrome ที่': 'No photo or file picker? Open this page in Safari or Chrome at',
    '(หน้าต่างลงชื่อเข้าใช้ WiFi เลือกไฟล์ไม่ได้)': '(the Wi-Fi sign-in window cannot pick files)',
    'เพิ่มไอคอนลงหน้าจอ': 'Add icon to home screen',
    'เพิ่มไอคอนแล้ว': 'Icon added',
    'เปิดใน Safari หรือ Chrome ก่อน': 'Open in Safari or Chrome first',
    'หน้าต่างลงชื่อเข้าใช้ WiFi เพิ่มไอคอนไม่ได้ ให้เปิด Safari หรือ Chrome แล้วพิมพ์': 'The Wi-Fi sign-in window cannot add icons. Open Safari or Chrome and type',
    'กดปุ่ม <b>แชร์</b> (สี่เหลี่ยมมีลูกศรขึ้น) ที่แถบที่อยู่ แล้วเลือก <b>เพิ่มไปยังหน้าจอโฮม</b>': 'Tap <b>Share</b> (square with an up arrow) in the address bar, then choose <b>Add to Home Screen</b>',
    'ใน Safari กดปุ่ม <b>แชร์</b> (สี่เหลี่ยมมีลูกศรขึ้น) แล้วเลือก <b>เพิ่มไปยังหน้าจอโฮม</b> กด <b>เพิ่ม</b>': 'In Safari tap <b>Share</b> (square with an up arrow), choose <b>Add to Home Screen</b>, then <b>Add</b>',
    'ใน Chrome กดเมนู <b>⋮</b> มุมขวาบน แล้วเลือก <b>เพิ่มลงในหน้าจอหลัก</b> (หรือ <b>ติดตั้งแอป</b>) กด <b>เพิ่ม</b>': 'In Chrome tap the <b>⋮</b> menu at the top right, choose <b>Add to Home screen</b> (or <b>Install app</b>), then <b>Add</b>',
    'Chrome / Edge: กดเมนู <b>⋮</b> หรือ <b>…</b> แล้วเลือก <b>แคสต์ บันทึก และแชร์ → สร้างทางลัด</b> (Edge: <b>แอป → ติดตั้งเว็บไซต์นี้เป็นแอป</b>) ติ๊ก <b>เปิดเป็นหน้าต่าง</b> · Safari บน Mac: เมนู <b>ไฟล์ → เพิ่มไปที่ Dock</b>': 'Chrome / Edge: open the <b>⋮</b> or <b>…</b> menu and choose <b>Cast, save and share → Create shortcut</b> (Edge: <b>Apps → Install this site as an app</b>), tick <b>Open as window</b> · Safari on Mac: <b>File → Add to Dock</b>',
    'ไอคอนนี้เปิดหน้าเกมของสนาม เครื่องต้องต่อ WiFi ของสนามอยู่จึงจะใช้ได้': 'The icon opens the game page. The device must be on the venue Wi-Fi for it to work.',
    // ---------------------------------------------------------------- other
    'นัดแรก {z} ยิงซ้ำ!': 'First hit {z}, shoot again!',
    'โหลดยอดขายไม่ได้ ลองเข้าสู่ระบบใหม่': 'Could not load sales. Try signing in again.',
    'พิมพ์ป้ายได้จากหน้าผู้ดูแลบนเครื่องที่ต่อ WiFi สนาม': 'Print the poster from the staff page on a device connected to the venue Wi-Fi',
  };

  const LANGS = { th: null, en: EN };
  const KEY = 'tr.lang';

  function pick() {
    try {
      const v = JSON.parse(localStorage.getItem(KEY));
      if (v in LANGS) return v;
    } catch {
      /* no storage: fall through to the phone's language */
    }
    const prefs = navigator.languages?.length ? navigator.languages : [navigator.language || 'th'];
    return prefs.some((l) => String(l).toLowerCase().startsWith('th')) ? 'th' : 'en';
  }

  let lang = pick();
  document.documentElement.lang = lang;

  const fill = (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s);

  function t(th, vars) {
    const dict = LANGS[lang];
    const s = dict && dict[th] != null ? dict[th] : th;
    return fill(s, vars);
  }

  // Hub messages: "หุ่น 2 ยังไม่ออนไลน์" -> pattern "หุ่น {n} ยังไม่ออนไลน์" -> "Target 2 is not online yet".
  function tHub(text) {
    const dict = LANGS[lang];
    if (!dict || !text) return text;
    if (dict[text] != null) return dict[text];
    const nums = [];
    const pattern = String(text).replace(/\d+/g, (d) => (nums.push(d), '{n}'));
    const out = dict[pattern];
    if (out == null) return text;
    let i = 0;
    return out.replace(/\{n\}/g, () => nums[i++] ?? '');
  }

  // Names the hub fills in when a player leaves the name empty ("ผู้เล่น 1").
  function playerName(name) {
    const m = /^ผู้เล่น (\d+)$/.exec(name ?? '');
    return m ? t('ผู้เล่น {n}', { n: m[1] }) : name;
  }

  // Static markup: <span data-i18n="ไทย"> and aria-label via data-i18n-aria.
  function apply(root = document) {
    root.querySelectorAll('[data-i18n]').forEach((el) => (el.textContent = t(el.dataset.i18n)));
    root.querySelectorAll('[data-i18n-aria]').forEach((el) => el.setAttribute('aria-label', t(el.dataset.i18nAria)));
  }

  function set(next) {
    if (!(next in LANGS)) return;
    lang = next;
    document.documentElement.lang = next;
    window.dispatchEvent(new Event('langchange'));
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* private mode: choice lasts for this page only */
    }
  }

  window.I18N = {
    t,
    tHub,
    playerName,
    apply,
    set,
    get lang() {
      return lang;
    },
    locale: () => (lang === 'en' ? 'en-GB' : 'th-TH'),
  };
})();
