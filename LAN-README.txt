IMPOSTER - LAN GAME (play on everyone's own phone, same Wi-Fi)
================================================================

How it works
  One device is the HOST. It runs a tiny helper program (server.js or server.py).
  Friends open a link on their phones, type their name, and are added as players.
  Each person sees their own role card on their own phone. Voting is still done out
  loud, and the host taps the result. Nothing to install on the friends' phones, and no
  website hosting. Internet is only needed ONCE, on the host, so it can download the
  game's styling file (see "Working without internet").

Why a helper program? A web page can't act as a server by itself, so something has to
listen for the phones. That is all this does. It also serves the game page.

STEP 1: Run the helper on the host device
  Option A (Node.js):    node server.js
  Option B (Python 3):   python3 server.py      (on Windows: python server.py)

  It prints something like:

     1) HOST (you): open this on the device you will play on
          http://192.168.1.23:8080/?host=K7P2QX
     2) FRIENDS: open this on their phones (same Wi-Fi)
          http://192.168.1.23:8080/

STEP 2: Host opens the HOST link
  Open the first link on the device you play on (the laptop, or a phone on the same Wi-Fi).
  You land in the lobby. Turn "I'm playing too" off if you only want to referee.

STEP 3: Friends open the JOIN link
  They type a name and appear in your lobby. Press Start game (3+ players).
  Each phone shows that player's own card: hold to reveal, tap "Got it".
  Then press "Start discussion". Votes are tapped by the host, and results appear on everyone's phone.

Good to know
  * Everyone must be on the same Wi-Fi. "Guest" or public Wi-Fi often blocks phones from
    talking to each other (client isolation). A phone hotspot or home Wi-Fi works.
  * The first time, Windows or a firewall may ask whether to allow Node/Python. Choose
    "Private networks" / Allow.
  * Which device can host? Anything that can run Node or Python: a Windows/Mac/Linux
    laptop, or an Android phone using the Termux app (pkg install python, then
    python server.py). iPhones cannot be the host, but can join.
  * If a phone locks or loses Wi-Fi, it shows as offline to the host and reconnects by
    itself when it wakes up. If someone really left, the host taps "Left".
  * Players who open the game from the LAN link can't "install" it or keep the screen
    awake (browsers only allow that on secure https pages). Turn off auto-lock on phones
    if the screen keeps sleeping.
  * Keep the host key private (it lets someone become the host). Stop with Ctrl+C.

Working without internet
  The game's look (styling) is a file the host program downloads the first time it starts
  (you will see "Downloading the game styling..."). After that it keeps a copy in the
  "vendor" folder and hands it to every phone, so the game works on a Wi-Fi with no
  internet at all (a hotspot with no data, a router that is not online).
  If the host had no internet on its first start, run the server again once you are online,
  or run:  node get-tailwind.js   (or)   python3 get-tailwind.py
  Until then, phones need internet for the styling, and show a red bar if they have none.

Playing without LAN
  Open index.html directly (or the hosted copy) and use "Pass the Phone" as before.

Want friends anywhere, not just on your Wi-Fi?
  See ONLINE-HOSTING.txt (a hosted website with room codes: node server.js --online).
