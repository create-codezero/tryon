from flask import Flask, render_template

app = Flask(__name__, static_folder='static', template_folder='templates')

@app.route('/')
def index():
    return render_template('index.html')

@app.route('/sleeve-movement')
def sleeve_movement():
    return render_template('sleeve_movement.html')

if __name__ == '__main__':
    # Running on 0.0.0.0 allows you to test on your mobile device on the same network
    app.run(
        host='0.0.0.0',
        port=5002,
        debug=True,
        use_reloader=False
    )